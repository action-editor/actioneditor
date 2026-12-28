/**
 * PipelineSourcesTab — Source content browsing tab for the pipeline detail drawer.
 *
 * Mirrors the source-browsing section of GenerateColumn (content-pipelines.tsx)
 * but adapted for the editor's dark theme and narrow vertical panel layout.
 * Includes inline transcription via TranscribeButton on media files.
 */

import { getExternalHost } from "@/packages/editor-host";
import { askConfirm } from "@/lib/editor/web-confirm";
import {
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Eye,
	FileDown,
	FileText,
	FileUp,
	Film,
	Folder,
	FolderOpen,
	FolderPlus,
	HardDrive,
	Image as ImageIcon,
	Laptop,
	Link2,
	Loader2,
	Mic,
	Music,
	Pencil,
	Plus,
	RefreshCw,
	Table,
	Trash2,
	Upload,
	UserPlus,
	Users,
	X,
} from "lucide-react";
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useFormatter, useTranslations } from "use-intl";
import {
	type ChunkProgress,
	InlineTranscriptViewer,
	TranscribeButton,
	type TranscribePartInput,
	type TranscriptResult,
	type TranscriptWord,
} from "@/components/transcribe-button";
import { TranscribeChunkBar } from "@/components/transcribe-chunk-bar";
import { fetchAllBrowsePages } from "@/lib/util/browse-all-pages";
import {
	foldChunkParts,
	foldersBeforeFiles,
	parseManifest,
	type SourcePart,
} from "@/lib/bulk-generate/source-parts";
import { adoptPolledJobId, TRANSCRIBE_CLIENT_CEILING_MS } from "@/lib/job/poll";
import {
	normalizeSelectedFileSource,
	omitSelectedFilesForSource,
	selectedFileBelongsToSource,
	selectedFileCompositeKey,
	selectedFileFromVisibleItem,
	selectedFileLookupKey,
} from "@/lib/pipeline/selected-files";
import type { FileMatch, MatchSource } from "@/lib/media/search/types";
import { type FileSearchHit, searchCloudFile } from "../services/file-moment-search";
import { deleteTranscriptEdits, transcriptEditSourceType } from "@/lib/transcript/edits-client";
import { loadSavedTranscribeResume, localTranscribeResume, resumeMarks } from "@/lib/transcript/page-resume";
import type { VisionFileStatus } from "@/lib/source/vision/types";
import { shownFileName } from "./library-file-kind";
import { VisionIndexControl } from "./VisionIndexControl";
import { loadedSttModelId, localFailureGoesToCloud } from "@/lib/transcript/stt-model";
import { TranscribeRunOn, useTranscribeMachines } from "../components/RunOnChoice";
import { useExportCapabilities } from "@/lib/render/use-export-capabilities";
import {
	createFolderInSource,
	deleteFromSource,
	type CloudSourceProvider,
	type SourceProvider,
	uploadToSource,
} from "../services/pipeline-source-upload";
import { guestSignInHref } from "@/lib/editor/session";
import { offerCloudToGuest } from "@/lib/browser-ai/device-refused";
import { siteCloudForMe } from "../services/site-gpu-offer";
import {
	addLocalFiles,
	canPickLocalDirectory,
	canPickLocalHandles,
	deleteLocalSource,
	listLocalSources,
	LOCAL_SOURCE_ID,
	LOCAL_SOURCE_LABEL,
	localSourceUrl,
	pickLocalDirectory,
	pickLocalFiles,
	setLocalSourceTranscript,
	setLocalSourceTranscriptPartial,
	subscribeLocalSources,
} from "../services/local-sources";
import {
	beginLocalTranscribeJob,
	endLocalTranscribeJob,
	reportLocalTranscribeJob,
	useLocalTranscribeJob,
} from "../services/local-transcribe-jobs";
import { useUIStore } from "../stores/ui-store";
import { EntityShareDialog, type ShareFileRef } from "./EntityShareDialog";
import type { CloudExportFile } from "../services/cloud-source-bundle";
import { CloudSourceExportDialog } from "./CloudSourceExportDialog";
import { LocalSourceExportDialog } from "./LocalSourceExportDialog";
import {
	FindSimilarButton,
	FindSimilarPanel,
	type FindSimilarTarget,
	momentPreviewFile,
} from "./FindSimilarPanel";
import {
	MomentList,
	type MomentRow,
	SnippetText,
	withoutNearby,
} from "./MomentList";
import { SourceAddToTimelineButton, sourceFileRef, sourceRowDragProps } from "./SourceAddToTimelineButton";
import { MoveSourceFileButton } from "./MoveSourceFileButton";
import type { FileTranscriptData } from "./PipelineDetailDrawer";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { RssFeedsSection } from "./RssFeedsSection";
import {
	canEditSourceInDocument,
	canPreviewSourceFile,
	openSourceInDocumentEditor,
	openSourcePreview,
	previewKindForSourceFile,
	SourceFilePreviewDialog,
	type SourcePreviewFile,
	type SourcePreviewSession,
} from "./SourceFilePreviewDialog";
import { SourceFileThumb } from "./SourceFileThumb";
import { PptxToVideoButton } from "./PptxToVideoButton";
import {
	fileListClass,
	agoLabel,
	FileCoverageBadge,
	FileMatchFilter,
	hitMoments,
	MomentCountBadge,
	ROW_MOMENT_LIMIT,
	SourceSearchBar,
	type SourceViewMode,
	useSourceSearch,
} from "./SourceSearch";
import { useSharedWithMe } from "./shared-with-me";
import { useMyFilesHomeLabel } from "@/lib/storage/my-files-home-label";
import {
	clusterSortFiles,
	useSourceVisionStatuses,
} from "./use-source-vision";
import { WebsiteSourcesSection } from "./WebsiteSourcesSection";
import { LIBRARY_MEDIA_CHANGED, ShareLinkAdd } from "./ShareLinkAdd";
import { FeatureLockBadge } from "./feature-lock";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import { SOURCE_FILE_ACCEPT } from "@/lib/doc-parse/kinds";

/* ------------------------------------------------------------------ */
/*  Types (mirrored from content-pipelines.tsx)                        */
/* ------------------------------------------------------------------ */

/** A file or folder as a source's browse lists it. */
interface SourceItem {
	id: string;
	type: "file" | "folder";
	name: string;
	size?: number;
	extension?: string;
	url?: string;
	contentType?: string;
}

/** A file on this computer, as the list shows it. Its blob: URL is filled in on browse. */
function localSourceItem(row: {
	id: string;
	name: string;
	size: number;
	type: string;
}): SourceItem {
	return {
		id: row.id,
		type: "file",
		name: row.name,
		size: row.size,
		contentType: row.type || undefined,
	};
}

function sourceItemPreview(
	item: SourceItem,
	provider: string,
	sourceId?: string,
): SourcePreviewFile {
	return {
		name: item.name,
		url: item.url,
		contentType: item.contentType,
		fileId: item.id,
		provider,
		sourceId,
	};
}

function editSourceFile(
	file: SourcePreviewFile,
	parentFolderId?: string,
): (() => void) | undefined {
	if (!canEditSourceInDocument(file)) return undefined;
	return () => {
		openSourceInDocumentEditor(file, { parentFolderId });
	};
}

interface GhlLocation {
	id: string;
	location_id: string;
	location_name: string;
}

export interface SelectedFile {
	fileId: string;
	sourceId: string;
	provider: string;
	name: string;
	url?: string;
	contentType?: string;
	/**
	 * When this source was uploaded too large and split, `parts` is the ordered
	 * manifest of overlapping chunks (global seconds). The file is presented as
	 * one logical source; generation maps clip windows onto the containing part.
	 * See lib/bulk-generate/source-parts.ts.
	 */
	parts?: import("@/lib/bulk-generate/source-parts").SourcePart[];
	/** Global duration across all parts (seconds), for chunked sources. */
	totalDurationSec?: number;
}

interface SourceEntry {
	id: string;
	provider: "HighLevel" | "SharedStorage" | "Rss" | "Local" | "Share";
	accountName: string;
	isReal: boolean;
}

/** A pasted shared link (ShareLinkAdd), listed as a source of its own. */
interface SavedShareLinkRow {
	id: string;
	providerLabel: string;
	title: string | null;
	url: string;
	recursive: boolean;
	fileCount: number;
}

/** The source id a pasted link's files carry in selectedFiles (lib/share/links.ts shareSelectedSourceId). */
/** The media an external host offers (a WordPress site's Media Library), when the editor was opened from one. */
function ExternalHostMediaSource() {
	const MediaSource = getExternalHost()?.MediaSource;
	return MediaSource ? <MediaSource compact /> : null;
}

const SHARE_SOURCE_PREFIX = "share:";
/** Fallback source names, kept in English on the entry; accountLabel shows them translated. */
const SHARED_LINK_LABEL = "Shared link";

/** "This computer": files kept in this browser (services/local-sources.ts). */
const LOCAL_SOURCE: SourceEntry = {
	id: LOCAL_SOURCE_ID,
	provider: "Local",
	accountName: LOCAL_SOURCE_LABEL,
	isReal: true,
};

/* ------------------------------------------------------------------ */
/*  Hooks (replicated from content-pipelines.tsx patterns)             */
/* ------------------------------------------------------------------ */

function useGhlLocations(url?: string) {
	const [locations, setLocations] = useState<GhlLocation[]>([]);
	const [loading, setLoading] = useState(false);

	const refresh = useCallback(() => {
		if (!url) return;
		setLoading(true);
		fetch(url)
			.then((r) => r.json())
			.then((d) => setLocations(d.locations ?? []))
			.catch(() => {})
			.finally(() => setLoading(false));
	}, [url]);

	useEffect(() => {
		refresh();
	}, [refresh]);

	return { locations, loading, refresh };
}


/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Subset of the editor cloud-source context needed for connecting sources. */
interface EditorCloudSources {
	userId?: string | null;
}

/**
 * Reads the cloud-source context injected by the editor host onto
 * `window.__mediaEditorCloudSources`. Mirrors the accessor in
 * CloudSourcesSection so the drawer can offer the same connect actions.
 */
function getCloudSources(): EditorCloudSources | null {
	if (typeof window === "undefined") return null;
	const w = window as unknown as Record<string, unknown>;
	return (
		(w.__mediaEditorCloudSources as EditorCloudSources | undefined) ?? null
	);
}

/** Returns true if the file is a video or audio file based on name or content type. */
function isMediaFile(name: string, contentType?: string): boolean {
	const videoExts = /\.(mp4|mov|webm|mkv|avi|m4v|wmv)$/i;
	const audioExts = /\.(mp3|wav|ogg|m4a|aac|flac|wma)$/i;
	if (videoExts.test(name) || audioExts.test(name)) return true;
	if (contentType) {
		if (contentType.startsWith("video/") || contentType.startsWith("audio/"))
			return true;
	}
	return false;
}

/** Human duration for a split source's global length, e.g. "50m43s". */
function formatDuration(totalSec: number): string {
	const s = Math.max(0, Math.round(totalSec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	return h > 0 ? `${h}h${m}m` : `${m}m${sec}s`;
}

function resolveMediaType(
	name: string,
	contentType?: string,
): "video" | "audio" {
	const audioExts = /\.(mp3|wav|ogg|m4a|aac|flac|wma)$/i;
	if (audioExts.test(name)) return "audio";
	if (contentType?.startsWith("audio/")) return "audio";
	return "video";
}

function getFileIcon(name: string, contentType?: string) {
	const ext = name.split(".").pop()?.toLowerCase() ?? "";
	const ct = contentType ?? "";
	if (ct.startsWith("video/") || /^(mp4|mov|webm|mkv|avi)$/.test(ext))
		return <Film size={14} className="text-violet-11 shrink-0" />;
	if (ct.startsWith("audio/") || /^(mp3|wav|ogg|m4a|aac)$/.test(ext))
		return <Music size={14} className="text-amber-11 shrink-0" />;
	if (ct.startsWith("image/") || /^(jpg|jpeg|png|gif|webp|svg)$/.test(ext))
		return <ImageIcon size={14} className="text-emerald-11 shrink-0" />;
	if (
		/^(csv|tsv|tab|xlsx|xls)$/.test(ext) ||
		ct.includes("spreadsheet") ||
		ct === "text/csv" ||
		ct === "text/tab-separated-values" ||
		ct === "application/vnd.ms-excel"
	) {
		return <Table size={14} className="text-cyan-11 shrink-0" />;
	}
	return <FileText size={14} className="text-text-muted shrink-0" />;
}

function formatSize(bytes?: number): string {
	if (!bytes) return "";
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
	if (bytes < 1024 * 1024 * 1024)
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

/**
 * The bar above a pasted link's files: tick every file in the folder in view,
 * and read the link again for files past the last batch (100 per add).
 */
const ShareSourceTools: React.FC<{
	link: SavedShareLinkRow | undefined;
	files: SourceItem[];
	selectedCount: number;
	onSelectAll: () => void;
	onClearAll: () => void;
	onAdded: () => void;
}> = ({ link, files, selectedCount, onSelectAll, onClearAll, onAdded }) => {
	const t = useTranslations("pipelineSources.sourcesTab");
	const [busy, setBusy] = useState(false);
	const [more, setMore] = useState<{ fileCount: number; totalBytes: number } | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const ask = async (confirm: boolean) => {
		if (!link) return;
		setBusy(true);
		setNote(null);
		try {
			const res = await fetch("/api/share-links", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ url: link.url, recursive: link.recursive, confirm }),
			});
			const data = (await res.json().catch(() => ({}))) as {
				error?: string;
				fileCount?: number;
				totalBytes?: number;
				added?: unknown[];
				truncated?: boolean;
			};
			if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
			if (!confirm) {
				if (!data.fileCount) {
					setMore(null);
					setNote(t("shareTools.allHere"));
				} else setMore({ fileCount: data.fileCount, totalBytes: data.totalBytes ?? 0 });
				return;
			}
			setMore(null);
			const n = data.added?.length ?? 0;
			setNote(data.truncated ? t("shareTools.linkedMoreTruncated", { count: n }) : t("shareTools.linkedMore", { count: n }));
			window.dispatchEvent(new CustomEvent(LIBRARY_MEDIA_CHANGED));
			onAdded();
		} catch (e) {
			setNote(e instanceof Error ? e.message : t("shareTools.couldNotRead"));
		} finally {
			setBusy(false);
		}
	};
	const fileCount = files.filter((f) => f.type === "file").length;
	const allOn = fileCount > 0 && selectedCount >= fileCount;
	return (
		<div className="px-2 py-1 mb-1 space-y-1 text-10px text-text-muted" data-share-source-tools>
			<div className="flex items-center gap-2 flex-wrap">
				{fileCount > 0 && (
					<button
						type="button"
						onClick={allOn ? onClearAll : onSelectAll}
						className="hover:text-text-primary transition-colors"
						title={allOn ? t("shareTools.untickTitle") : t("shareTools.useAllTitle")}
					>
						{allOn ? t("shareTools.clearHere", { count: fileCount }) : t("shareTools.selectAllHere", { count: fileCount })}
					</button>
				)}
				<button
					type="button"
					onClick={() => void ask(false)}
					disabled={busy || !link}
					className="ml-auto inline-flex items-center gap-1 hover:text-text-primary transition-colors disabled:opacity-50"
					title={link?.recursive ? t("shareTools.addMoreTitleRecursive") : t("shareTools.addMoreTitle")}
				>
					{busy && !more ? <RefreshCw size={10} className="animate-spin" /> : <Plus size={10} />}
					{t("shareTools.addMore")}
				</button>
			</div>
			{more && (
				<div className="flex items-center gap-2">
					<span>
						{more.totalBytes > 0
							? t("shareTools.moreFilesSize", { count: more.fileCount, size: (more.totalBytes / 1e9).toFixed(1) })
							: t("shareTools.moreFiles", { count: more.fileCount })}
					</span>
					<button
						type="button"
						onClick={() => void ask(true)}
						disabled={busy}
						className="ml-auto rounded bg-accent-9 px-2 py-0.5 text-white hover:bg-accent-10 disabled:opacity-60"
					>
						{busy ? t("adding") : t("shareTools.addCount", { count: more.fileCount })}
					</button>
				</div>
			)}
			{note && <p>{note}</p>}
		</div>
	);
};

function providerIcon(provider: string) {
	switch (provider) {
		case "Local":
			return <Laptop size={14} className="text-sky-11 shrink-0" />;
		case "HighLevel":
			return <Cloud size={14} className="text-emerald-11 shrink-0" />;
		case "SharedStorage":
			return <HardDrive size={14} className="text-cyan-11 shrink-0" />;
		case "Share":
			return <Link2 size={14} className="text-indigo-11 shrink-0" />;
		default:
			return <Folder size={14} className="text-text-muted shrink-0" />;
	}
}

/* ------------------------------------------------------------------ */
/*  Selectable file item                                               */
/* ------------------------------------------------------------------ */

interface SourceFileItemProps {
	viewMode: SourceViewMode;
	item: SourceItem;
	/** The source the file is listed under. */
	provider?: string;
	sourceId?: string;
	isSelected: boolean;
	hasTranscript?: boolean;
	/** Which source the file lives in. Only shown when the list spans sources. */
	sourceLabel?: string;
	/** Transcript text around a search match, shown instead of nothing useful. */
	snippet?: string;
	onToggle: () => void;
	onPreview?: () => void;
	/** Opens the full /document editor for text, PDF, sheets, and Office files. */
	onEdit?: () => void;
	/** Opens the share dialog for this file. Omitted where sharing isn't offered. */
	onShare?: () => void;
	/** Export the file's transcript, vision data, cards and clip ideas as a zip. */
	onExportData?: () => void;
	onDelete?: () => void;
	deleting?: boolean;
	/** Move-to-folder control. Omitted for files the user does not administer. */
	move?: React.ReactNode;
	visionStatus?: VisionFileStatus | null;
	/**
	 * A control of the row's own, kept outside the select button so it can be
	 * clicked on its own (a search row's moment count). Always visible.
	 */
	badge?: React.ReactNode;
	/** "Find similar files and moments". Omitted for files on this computer. */
	onFindSimilar?: () => void;
	/** The similar files for this row are open. */
	findSimilarOpen?: boolean;
}

/**
 * One selectable file, in whichever of the three view modes is active.
 *
 * Both the expanded accordion and the search results render through here so a
 * file looks and behaves the same in either place — a file found by search is
 * checked, previewed and transcribed exactly like one found by browsing.
 */
export const SourceFileItem: React.FC<SourceFileItemProps> = ({
	viewMode,
	item,
	provider,
	sourceId,
	isSelected,
	hasTranscript,
	sourceLabel,
	snippet,
	onToggle,
	onPreview,
	onEdit,
	onShare,
	onExportData,
	onDelete,
	deleting,
	move,
	visionStatus,
	badge,
	onFindSimilar,
	findSimilarOpen,
}) => {
	// The file as the timeline takes it: a drag onto a row or the empty timeline,
	// and the Add to timeline button (SourceAddToTimelineButton.tsx).
	const t = useTranslations("pipelineSources.sourcesTab");
	const timelineFile = sourceFileRef(provider, sourceId, item);
	const drag = sourceRowDragProps(timelineFile);
	const checkbox = (
		<div
			className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 transition-colors ${
				isSelected ? "bg-primary border-primary" : "border-text-muted"
			}`}
		>
			{isSelected && <Check size={9} className="text-gray-12" />}
		</div>
	);

	const meta = (
		<>
			{item.size ? (
				<span className="text-9px text-text-muted">
					{formatSize(item.size)}
				</span>
			) : null}
			{visionStatus?.status === "running" ? (
				<span className="inline-flex items-center gap-0.5 text-9px text-text-muted">
					<Loader2 size={8} className="animate-spin" />
					{t("fileItem.indexing")}
				</span>
			) : null}
			{sourceLabel && (
				<span className="text-9px text-text-muted truncate">
					{sourceLabel}
				</span>
			)}
			{hasTranscript && (
				<span className="text-9px text-primary font-medium">
					✓ {t("fileItem.transcribed")}
				</span>
			)}
		</>
	);

	const actions = (
		<>
			{onEdit && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onEdit();
					}}
					title={t("fileItem.edit")}
					className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
				>
					<Pencil size={12} />
				</button>
			)}
			<PptxToVideoButton
				file={{ name: item.name, url: item.url, contentType: item.contentType, fileId: item.id, provider, sourceId }}
			/>
			{onPreview && (
				<button
					type="button"
					data-tour="source-file-preview-btn"
					data-preview-kind={previewKindForSourceFile(item.name, item.contentType)}
					onClick={(e) => {
						e.stopPropagation();
						onPreview();
					}}
					title={t("fileItem.preview")}
					className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
				>
					<Eye size={12} />
				</button>
			)}
			{/* The whole file onto the open timeline (a guest's too), whatever its source. */}
			<SourceAddToTimelineButton file={timelineFile} />
			{onFindSimilar && (
				<FindSimilarButton onClick={onFindSimilar} active={findSimilarOpen} />
			)}
			{onShare && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onShare();
					}}
					title={t("fileItem.share")}
					className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
				>
					<UserPlus size={12} />
				</button>
			)}
			{onExportData && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onExportData();
					}}
					title={t("fileItem.exportData")}
					className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
				>
					<FileDown size={12} />
				</button>
			)}
			{move}
			{onDelete && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onDelete();
					}}
					disabled={deleting}
					title={t("fileItem.delete")}
					className="p-1.5 rounded text-text-muted hover:text-red-11 hover:bg-red-10/10 transition-colors shrink-0 disabled:opacity-50"
				>
					{deleting ? (
						<RefreshCw size={12} className="animate-spin" />
					) : (
						<Trash2 size={12} />
					)}
				</button>
			)}
		</>
	);

	if (viewMode === "list") {
		return (
			// A badge beside the actions leaves the name no room in this narrow panel,
			// so a row with one puts them on a line of their own.
			<div className={`group flex gap-1 ${badge ? "flex-col" : "items-center"}`} {...drag}>
				<button
					type="button"
					onClick={onToggle}
					onDoubleClick={(e) => {
						if (!onEdit && !onPreview) return;
						e.preventDefault();
						e.stopPropagation();
						if (onEdit) onEdit();
						else onPreview?.();
					}}
					className={`${badge ? "w-full" : "flex-1"} min-w-0 flex items-center gap-2 px-2 py-1.5 rounded-md transition-colors text-left ${
						isSelected
							? "bg-primary/10 border border-primary/30"
							: "hover:bg-background-tertiary border border-transparent"
					}`}
				>
					{checkbox}
					{getFileIcon(item.name, item.contentType)}
					<div className="flex-1 min-w-0">
						<p className="text-11px text-text-primary truncate" title={item.name}>
							{shownFileName(item.name)}
						</p>
						<div className="flex items-center gap-1.5 min-w-0">{meta}</div>
						{snippet && (
							<p className="text-9px text-text-secondary italic line-clamp-2 mt-0.5">
								“<SnippetText text={snippet} />”
							</p>
						)}
					</div>
				</button>
				{badge ? (
					<div className="flex min-w-0 flex-wrap items-center gap-1 pl-2">
						{badge}
						<div className="ml-auto flex items-center">{actions}</div>
					</div>
				) : (
					actions
				)}
			</div>
		);
	}

	// Grid tile. The actions sit in a hover overlay so the tile stays legible at
	// small sizes; the checkbox is always visible because it is the primary act.
	const large = viewMode === "large";
	return (
		<div className="relative group" {...drag}>
			<button
				type="button"
				onClick={onToggle}
				onDoubleClick={(e) => {
					if (!onEdit && !onPreview) return;
					e.preventDefault();
					e.stopPropagation();
					if (onEdit) onEdit();
					else onPreview?.();
				}}
				className={`w-full flex flex-col items-center gap-1 p-2 rounded-md transition-colors text-center ${
					isSelected
						? "bg-primary/10 border border-primary/30"
						: "hover:bg-background-tertiary border border-transparent"
				}`}
			>
				<div className="absolute top-1.5 left-1.5 z-10">{checkbox}</div>
				<div
					className={`w-full overflow-hidden rounded bg-background-tertiary ${
						large ? "aspect-video" : "aspect-square"
					}`}
				>
					<SourceFileThumb
						key={`${item.id}:${item.url ?? ""}`}
						file={{
							name: item.name,
							url: item.url,
							contentType: item.contentType,
							fileId: item.id,
							provider,
							sourceId,
						}}
						iconSize={large ? 20 : 16}
					/>
				</div>
				<p className="w-full text-10px text-text-primary truncate" title={item.name}>
					{shownFileName(item.name)}
				</p>
				<div className="w-full flex items-center justify-center gap-1 flex-wrap">
					{meta}
				</div>
				{large && snippet && (
					<p className="w-full text-9px text-text-secondary italic line-clamp-2 text-left">
						“<SnippetText text={snippet} />”
					</p>
				)}
			</button>
			{badge ? <div className="flex justify-center pb-1">{badge}</div> : null}
			<div className="absolute top-1 right-1 flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity bg-background-elevated/90 rounded">
				{actions}
			</div>
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Moments and a file's own search                                    */
/* ------------------------------------------------------------------ */

/** A file-search hit as the moment list draws it. */
function fileHitRow(hit: FileSearchHit): MomentRow {
	const matchedOn: MatchSource[] = hit.matchedOn?.length
		? hit.matchedOn
		: hit.source
			? [hit.source]
			: hit.kind === "spoken"
				? ["transcript"]
				: hit.kind === "vision"
					? ["visual"]
					: [];
	return {
		t0: hit.t0,
		t1: hit.t1,
		snippet: hit.text,
		matchedOn,
		...(hit.standing ? { standing: true, coverage: hit.coverage } : {}),
	};
}

/**
 * One open Find similar panel: what it compares, the list whose row asked,
 * and whether the row's button (the whole file) or the file's own search box
 * (the moment the preview was last at) asked.
 */
type SimilarRequest = FindSimilarTarget & {
	list: "browse" | "search" | "shared";
	from: "row" | "searchBox";
};

/** The same panel: one per file, list and asking control. */
function sameSimilar(
	a: Pick<SimilarRequest, "list" | "from" | "provider" | "fileId">,
	b: Pick<SimilarRequest, "list" | "from" | "provider" | "fileId">,
): boolean {
	return (
		a.list === b.list &&
		a.from === b.from &&
		a.provider === b.provider &&
		a.fileId === b.fileId
	);
}

/**
 * Find similar is offered for cloud video and stills. What it compares (faces,
 * objects, captions, looks) comes from frames the server indexed, so sound
 * has nothing to match and a file on this computer has no server index.
 */
function canFindSimilar(file: SourcePreviewFile): boolean {
	if (!file.provider || file.provider === "Local" || !file.fileId) return false;
	const kind = previewKindForSourceFile(file.name, file.contentType, file.url);
	return kind === "video" || kind === "image";
}

/** A DOM id for the moment list under one search row. */
function momentListId(hitKey: string): string {
	return `source-moments-${hitKey.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/* ------------------------------------------------------------------ */
/*  Inline Source File Transcriber                                     */
/* ------------------------------------------------------------------ */

/**
 * Inline transcription widget for a single source file in the editor drawer.
 * Mirrors the SourceFileTranscriber from content-pipelines.tsx but uses
 * the editor's dark theme. Persists transcripts to external_media_transcripts.
 */
const SourceFileTranscriberInline: React.FC<{
	url?: string;
	fileId: string;
	name: string;
	contentType?: string;
	provider: string;
	/**
	 * The accordion source the file was listed under. Sent with transcript reads so
	 * the server can tell that a file belongs to a HighLevel
	 * location this user can browse — which is how a colleague's transcript of a
	 * file in a shared location stays visible instead of being transcribed twice.
	 */
	sourceId?: string;
	onTranscriptReady?: (
		fileId: string,
		result: TranscriptResult,
		clipAnalysis?: {
			status: string;
			clips: unknown[];
			chunks_done?: number;
			chunks_total?: number;
		},
	) => void;
	isTranscribed?: boolean;
	onViewTranscript?: (transcript?: TranscriptResult | null) => void;
	visionStatus?: VisionFileStatus | null;
	onVisionAsked?: () => void;
	/** Plays this file in the preview from `sec`: a hit in its own search. */
	onSeek?: (sec: number) => void;
	/**
	 * "Find similar" from the search box; the parent adds the preview's
	 * playhead for this file. Omitted for files on this computer.
	 */
	onFindSimilar?: () => void;
	findSimilarOpen?: boolean;
}> = ({
	url,
	fileId,
	name,
	contentType,
	provider,
	sourceId,
	onTranscriptReady,
	isTranscribed,
	onViewTranscript,
	visionStatus,
	onVisionAsked,
	onSeek,
	onFindSimilar,
	findSimilarOpen,
}) => {
	const tp = useTranslations("pipelineSources");
	const [result, setResult] = useState<TranscriptResult | null>(null);
	const [existingStatus, setExistingStatus] = useState<
		"none" | "done" | "failed" | "processing"
	>(isTranscribed ? "done" : "none");
	const [visionQuery, setVisionQuery] = useState("");
	const [visionHits, setVisionHits] = useState<FileSearchHit[]>([]);
	const [visionSearchNote, setVisionSearchNote] = useState("");
	// Only the newest search writes hits: a slow vision job from an earlier
	// query must not land on top of the current one, nor after unmount.
	const visionSearchSeq = useRef(0);
	useEffect(
		() => () => {
			visionSearchSeq.current += 1;
		},
		[],
	);
	const showVision = !(contentType ?? "").toLowerCase().startsWith("audio/");
	const resolvedUrl = url;
	const mediaType = resolveMediaType(name, contentType);
	const checkedRef = useRef(false);

	// Split sources are listed as their part 1 (the other parts are hidden by
	// PART_SUFFIX_RE), so `url` alone would only transcribe the opening slice.
	// Hydrate the parts manifest and hand the whole set to TranscribeButton.
	const [parts, setParts] = useState<TranscribePartInput[] | null>(null);
	// The whole part records (with endSec) for the cloud handoff: the worker
	// re-parses them with parseManifest, which drops a part without its bounds.
	const [manifestParts, setManifestParts] = useState<SourcePart[] | null>(null);
	const [totalDurationSec, setTotalDurationSec] = useState<number | null>(null);
	// Recorded at split time; authoritative even when the parts aren't all on the
	// current page of the provider listing. Absent for pre-existing uploads.
	const [totalBytes, setTotalBytes] = useState<number | null>(null);
	const [partsUnplayable, setPartsUnplayable] = useState(false);

	// Cloud offload — the in-browser Whisper model can't load reliably on
	// memory-constrained clients (iOS webviews: the ~40MB estimate balloons
	// past 250MB and the web process is jettisoned, reloading the page). On
	// mobile we hand transcription to the always-on SaladCloud worker instead.
	const exportCaps = useExportCapabilities();
	// A file on this computer has no cloud route: it is transcribed here or not at all.
	const isLocalFile = provider === "Local";
	// A run on this file in the preview shows here, and this row does not start a second one.
	const localJob = useLocalTranscribeJob(isLocalFile ? fileId : null);
	const [rowBusy, setRowBusy] = useState(false);
	const phone = exportCaps.ready && exportCaps.isMobile && !isLocalFile;
	// On a phone the cloud does it, unless one of the person's own machines is picked under Run on.
	const { picked: ownMachine } = useTranscribeMachines();
	const preferCloud = phone && !ownMachine;
	const [cloudPhase, setCloudPhase] = useState<
		"idle" | "dispatching" | "running" | "paused" | "error"
	>("idle");
	const [cloudJobId, setCloudJobId] = useState<string | null>(null);
	const [cloudMessage, setCloudMessage] = useState("");
	const [cloudChunks, setCloudChunks] = useState<{
		done: number;
		total: number;
	} | null>(null);
	const cloudPollRef = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (cloudPollRef.current) window.clearTimeout(cloudPollRef.current);
		},
		[],
	);

	// Load existing transcript/clip-analysis from the DB. Reused on mount and
	// after a cloud transcription job finishes.
	const [localResume, setLocalResume] = useState<{
		chunksDone: number;
		chunksTotal: number;
	} | null>(null);
	/** What a run that stopped had saved, read when Transcribe is pressed. */
	const loadResume = useCallback(
		async (signal: AbortSignal) => {
			if (provider !== "Local") return loadSavedTranscribeResume({ provider, fileId, sourceId }, signal);
			const { readLocalSource } = await import("../services/local-sources");
			const row = await readLocalSource(fileId);
			return row?.transcript ? null : localTranscribeResume(row?.transcriptPartial);
		},
		[provider, fileId, sourceId],
	);
	const loadExisting = useCallback(() => {
		// A file on this computer: its transcript lives in this browser.
		if (provider === "Local") {
			void import("../services/local-sources").then(async ({ readLocalSource }) => {
				const row = await readLocalSource(fileId);
				const saved = row?.transcript as Partial<TranscriptResult> | null | undefined;
				const partial = row?.transcriptPartial;
				if ((!saved || !Array.isArray(saved.words)) && partial && partial.words.length > 0) {
					// A run that stopped part way (a reload, a closed tab) carries on from its last chunk.
					const words = partial.words as TranscriptResult["words"];
					setLocalResume({ chunksDone: partial.chunksDone, chunksTotal: partial.chunksTotal });
					setExistingStatus("processing");
					const partialResult: TranscriptResult = {
						model: partial.model ?? "whisper",
						language: partial.language ?? "en",
						text: partial.text ?? joinCaptionWords(words.map((w) => w.text)),
						words,
						duration_sec: null,
					};
					setResult(partialResult);
					onTranscriptReady?.(fileId, partialResult);
					return;
				}
				if (!saved || !Array.isArray(saved.words)) return;
				const loadedResult: TranscriptResult = {
					model: saved.model ?? "whisper",
					language: saved.language ?? "en",
					text: saved.text ?? "",
					words: saved.words,
					duration_sec: saved.duration_sec ?? null,
				};
				setExistingStatus("done");
				setResult(loadedResult);
				onTranscriptReady?.(fileId, loadedResult);
			});
			return;
		}
		const scope = sourceId ? `&sourceId=${encodeURIComponent(sourceId)}` : "";
		fetch(
			`/api/external-transcripts?provider=${encodeURIComponent(provider)}&fileIds=${encodeURIComponent(fileId)}${scope}`,
			{ credentials: "same-origin" },
		)
			.then((res) => res.json())
			.then((data) => {
				const item = data.items?.[fileId];
				const manifest = parseManifest(item?.parts_json);
				if (manifest && manifest.parts.length > 1) {
					const inputs = manifest.parts.map((p) => ({
						url: p.url ?? "",
						startSec: p.startSec,
						overlapSec: p.overlapSec,
					}));
					if (inputs.every((p) => p.url)) {
						setParts(inputs);
						setManifestParts(manifest.parts);
						setTotalDurationSec(manifest.totalDurationSec);
						setTotalBytes(manifest.totalBytes ?? null);
					} else {
						setPartsUnplayable(true);
					}
				}
				const partialWords = Array.isArray(item?.transcript_json?.words)
					? item.transcript_json.words.length
					: 0;
				if (
					item?.transcript_json &&
					(item.transcript_status === "done" ||
						(item.transcript_status === "processing" && partialWords > 0))
				) {
					const loadedResult: TranscriptResult = {
						model: item.transcript_json.model ?? "whisper",
						language: item.transcript_json.language ?? "en",
						text: item.transcript_json.text ?? "",
						words: item.transcript_json.words ?? [],
						duration_sec: item.transcript_json.duration_sec ?? null,
					};
					setExistingStatus(
						item.transcript_status === "processing" ? "processing" : "done",
					);
					setResult(loadedResult);
					const clipData =
						(item.clip_analysis_status === "done" ||
							item.clip_analysis_status === "partial") &&
						item.clip_analysis_json
							? {
									status: item.clip_analysis_status,
									clips: item.clip_analysis_json as unknown[],
									chunks_done: item.clip_analysis_chunks_done as number,
									chunks_total: item.clip_analysis_chunks_total as number,
								}
							: undefined;
					onTranscriptReady?.(fileId, loadedResult, clipData);
				} else if (item?.transcript_status === "failed") {
					setExistingStatus("failed");
				}
			})
			.catch(() => {});
	}, [provider, fileId, sourceId, onTranscriptReady]);

	// Load existing transcript + parts manifest from the DB on mount. This runs
	// even when the parent already knows the file is transcribed, because a
	// re-transcribe still needs the manifest to cover every part.
	useEffect(() => {
		if (checkedRef.current) return;
		checkedRef.current = true;
		loadExisting();
	}, [loadExisting]);

	// A run the preview started has ended: read what it saved.
	const hadLocalJob = useRef(false);
	useEffect(() => {
		const running = localJob != null;
		if (hadLocalJob.current && !running && !rowBusy) loadExisting();
		hadLocalJob.current = running;
	}, [localJob, rowBusy, loadExisting]);

	// Serialize persistence writes through a chain so they commit in call order.
	// The partial-progress patches from onChunkComplete are fire-and-forget; without
	// ordering, the last {status:"processing"} write can land AFTER the final
	// {status:"done"} write and revert transcript_status, leaving a fully
	// transcribed source showing the Transcribe button again on reload. Mirrors
	// persistChain in mcp-relay-handlers.
	const persistChain = useRef<Promise<unknown>>(Promise.resolve());
	const persistTranscript = useCallback(
		(body: Record<string, unknown>) => {
			// A file on this computer keeps its transcript in this browser.
			if (provider === "Local") {
				if (body.status === "done" && body.transcript) {
					persistChain.current = persistChain.current.then(() =>
						setLocalSourceTranscript(fileId, body.transcript as Record<string, unknown>),
					);
				} else if (body.status === "processing" && body.transcript) {
					// Each chunk's words go on the record, so the preview shows them as they
					// come and a reload carries on from here.
					const t = body.transcript as TranscriptResult & { languageHeard?: string };
					if (t.words.length > 0) {
						persistChain.current = persistChain.current.then(() =>
							setLocalSourceTranscriptPartial(fileId, {
								words: t.words,
								text: t.text,
								model: t.model,
								language: t.language,
								...resumeMarks({ language: t.languageHeard }),
								chunksDone: Number(body.chunksDone) || 0,
								chunksTotal: Number(body.chunksTotal) || 0,
							}),
						);
					}
				}
				return persistChain.current;
			}
			persistChain.current = persistChain.current.then(() =>
				fetch("/api/external-transcripts", {
					method: "PATCH",
					credentials: "same-origin",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						provider,
						providerFileId: fileId,
						sourceId,
						filename: name,
						...body,
					}),
				}).catch(() => {
					/* non-critical */
				}),
			);
			return persistChain.current;
		},
		[provider, fileId, name, sourceId],
	);

	// Save transcript to DB
	const handleComplete = useCallback(
		async (transcriptResult: TranscriptResult) => {
			setResult(transcriptResult);
			setExistingStatus("done");
			onTranscriptReady?.(fileId, transcriptResult);

			await persistTranscript({
				contentType,
				status: "done",
				transcript: transcriptResult,
			});
		},
		[
			fileId,
			contentType,
			onTranscriptReady,
			persistTranscript,
		],
	);

	const cloudRetryRef = useRef<(() => void) | null>(null);
	const isGuest = useUIStore((s) => s.sessionMode === "guest");
	const handleError = useCallback(
		async (errorMsg: string) => {
			if (localFailureGoesToCloud(errorMsg) && !isLocalFile) {
				// A guest has no cloud: the reason first, and the account as an option after it.
				if (isGuest) {
					offerCloudToGuest(tp("transcribeButton.couldNotRunOnDevice"));
					setExistingStatus("failed");
					return;
				}
				// Where the site has no cloud open to this account, the failure stays a failure.
				if (await siteCloudForMe("transcribe")) {
					cloudRetryRef.current?.();
					return;
				}
			}
			setExistingStatus("failed");
			await persistTranscript({ status: "failed", error: errorMsg });
		},
		[persistTranscript, isGuest, isLocalFile, tp],
	);

	const handleChunkProgress = useCallback(
		async (progress: ChunkProgress) => {
			const partial: TranscriptResult = {
				model: loadedSttModelId(),
				language: progress.language || "en",
				text: joinCaptionWords(progress.partialWords.map((w) => w.text)),
				words: progress.partialWords,
				duration_sec: null,
			};
			setCloudChunks({
				done: progress.chunksDone,
				total: progress.chunksTotal,
			});
			reportLocalTranscribeJob(fileId, progress.chunksDone, progress.chunksTotal);
			setCloudMessage(
				progress.chunksTotal > 0
					? tp("sourcesTab.transcriber.localChunk", {
							n: Math.min(
								progress.chunksTotal,
								Math.max(1, progress.chunksDone + (progress.chunksDone < progress.chunksTotal ? 1 : 0)),
							),
							total: progress.chunksTotal,
						})
					: tp("sourcesTab.transcriber.localTranscribing"),
			);
			if (progress.partialWords.length > 0) {
				setResult(partial);
				setExistingStatus("processing");
				onTranscriptReady?.(fileId, partial);
			}
			await persistTranscript({
				status: "processing",
				transcript: { ...partial, ...resumeMarks(progress) },
				chunksDone: progress.chunksDone,
				chunksTotal: progress.chunksTotal,
			});
		},
		[persistTranscript, fileId, onTranscriptReady, tp],
	);

	// Offload transcription to the SaladCloud worker (bigger model, no local
	// download). Used on mobile and as a fallback when on-device fails.
	const handleTranscribeCloud = useCallback(
		async (existingJobId?: string) => {
			if (cloudPhase === "dispatching" || cloudPhase === "running") return;
			setCloudPhase("dispatching");
			setCloudMessage(tp("contentPipelines.transcriber.sendingToCloud"));
			if (existingJobId) {
				setExistingStatus("processing");
				setCloudPhase("running");
				setCloudMessage(tp("contentPipelines.transcriber.cloudTranscribing"));
			}

			const mediaUrl = resolvedUrl ?? "";
			if (!existingJobId && !mediaUrl) {
				setCloudPhase("error");
				setCloudMessage(tp("contentPipelines.transcriber.noPlayableUrl"));
				return;
			}

			let dispatch: {
				available?: boolean;
				status?: "running" | "done";
				jobId?: string;
				error?: string;
			} | null = null;
			try {
				if (existingJobId) {
					dispatch = {
						available: true,
						status: "running",
						jobId: existingJobId,
					};
				} else {
					const res = await fetch("/api/source-transcribe/offload", {
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							provider,
							fileId,
							url: mediaUrl,
							mediaType,
							name,
						}),
					});
					dispatch = await res.json();
					if (!res.ok) throw new Error(dispatch?.error || tp("contentPipelines.transcriber.offloadFailed"));
				}
			} catch (err) {
				setCloudPhase("error");
				setCloudMessage(
					tp("contentPipelines.transcriber.cloudFailed", {
						reason: err instanceof Error ? err.message : tp("contentPipelines.transcriber.errorReason"),
					}),
				);
				return;
			}

			if (dispatch?.available === false) {
				setCloudPhase("error");
				setCloudMessage(tp("contentPipelines.transcriber.cloudUnavailable"));
				return;
			}

			setExistingStatus("processing");

			if (dispatch?.status === "done") {
				loadExisting();
				setCloudPhase("idle");
				setCloudMessage("");
				return;
			}

			const jobId = dispatch?.jobId;
			if (jobId) setCloudJobId(jobId);
			if (!jobId) {
				setCloudPhase("error");
				setCloudMessage(tp("contentPipelines.transcriber.workerDidNotStart"));
				return;
			}
			setCloudPhase("running");
			setCloudMessage(tp("contentPipelines.transcriber.transcribingInCloud"));
			const startedAt = Date.now();
			let pollId = jobId;

			const poll = async () => {
				try {
					const r = await fetch(
						`/api/source-transcribe/offload?jobId=${encodeURIComponent(pollId)}`,
						{ credentials: "same-origin" },
					);
					const job = (await r.json()) as {
						jobId?: string;
						status?: string;
						progress?: {
							message?: string;
							chunksDone?: number;
							chunksTotal?: number;
						} | null;
						error?: string;
					};
					if (r.status === 404) {
						setCloudPhase("error");
						setCloudMessage(tp("contentPipelines.transcriber.jobNotFound"));
						return;
					}
					// The server follows a retry and names the job it is reporting.
					pollId = adoptPolledJobId(pollId, job);
					if (pollId !== jobId) setCloudJobId(pollId);
					if (job.status === "done") {
						loadExisting();
						setCloudChunks(null);
						setCloudPhase("idle");
						setCloudMessage("");
						return;
					}
					if (job.status === "paused") {
						setCloudPhase("paused");
						setCloudMessage(tp("contentPipelines.transcriber.paused"));
						return;
					}
					if (job.status === "error") {
						setCloudPhase("error");
						setCloudMessage(
							tp("contentPipelines.transcriber.cloudFailed", { reason: job.error || tp("contentPipelines.transcriber.unknownError") }),
						);
						setExistingStatus("failed");
						return;
					}
					if (
						typeof job.progress?.chunksDone === "number" &&
						typeof job.progress?.chunksTotal === "number" &&
						job.progress.chunksTotal > 0
					) {
						setCloudChunks({
							done: job.progress.chunksDone,
							total: job.progress.chunksTotal,
						});
						loadExisting();
					}
					if (job.progress?.message) setCloudMessage(job.progress.message);
					// A long file transcribes for hours and the server only gives up
					// after 6h without progress, so a live job never "times out" here.
					// Past that ceiling, say it is still running instead of offering a
					// retry that would start a duplicate.
					if (Date.now() - startedAt > TRANSCRIBE_CLIENT_CEILING_MS) {
						setCloudMessage(tp("contentPipelines.transcriber.stillTranscribing"));
						return;
					}
					cloudPollRef.current = window.setTimeout(poll, 3000);
				} catch {
					cloudPollRef.current = window.setTimeout(poll, 5000);
				}
			};
			cloudPollRef.current = window.setTimeout(poll, 2500);
		},
		[
			cloudPhase,
			resolvedUrl,
			provider,
			fileId,
			mediaType,
			name,
			loadExisting,
			tp,
		],
	);
	cloudRetryRef.current = () => {
		void handleTranscribeCloud();
	};

	const effectiveUrl = resolvedUrl ?? "";

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: only keeps clicks and keys on the transcribe/vision buttons inside from reaching the file row; those buttons are the controls
		<div
			className="mt-1 w-full"
			onClick={(e) => e.stopPropagation()}
			onKeyDown={(e) => e.stopPropagation()}
		>
			<div className="flex items-center gap-1.5 flex-wrap">
				{showVision ? (
					<VisionIndexControl
						file={{ provider, fileId, url: effectiveUrl || undefined, name, contentType }}
						status={visionStatus}
						onAsked={onVisionAsked}
					/>
				) : null}
				{preferCloud ? (
					/* Mobile: run transcription on the SaladCloud worker rather than
             downloading Whisper into the (crashing) webview. */
					existingStatus === "done" ? (
						<span className="inline-flex items-center gap-1 rounded-md border text-10px px-2 py-0.5 bg-primary/20 text-primary border-primary/30">
							<Mic size={10} /> {tp("sourcesTab.transcriber.transcribedCheck")}
						</span>
					) : (
						<>
						<button
							type="button"
							disabled={cloudPhase === "dispatching" || cloudPhase === "running"}
							onClick={(e) => {
								e.stopPropagation();
								void handleTranscribeCloud();
							}}
							className={`inline-flex items-center gap-1 rounded-md border text-10px px-2 py-0.5 transition-colors ${
								cloudPhase === "dispatching" || cloudPhase === "running"
									? "bg-accent-9/20 text-accent-11 border-accent-8/30"
									: cloudPhase === "error"
										? "bg-red-9/20 text-red-11 border-red-8/30 hover:bg-red-10/30"
										: "bg-indigo-9/20 text-indigo-11 border-indigo-8/30 hover:bg-indigo-10/30"
							} disabled:opacity-70`}
						>
							<Cloud size={10} />
							{cloudPhase === "dispatching" || cloudPhase === "running"
								? cloudMessage || tp("sourcesTab.transcriber.transcribing")
								: cloudPhase === "error"
									? tp("contentPipelines.transcriber.retryCloud")
									: tp("sourcesTab.transcriber.transcribeCloud")}
							{cloudPhase !== "dispatching" && cloudPhase !== "running" ? (
								<FeatureLockBadge feature="cloud_compute" bucket="cloud_transcribe" />
							) : null}
						</button>
						<TranscribeRunOn deviceOff disabled={cloudPhase === "dispatching" || cloudPhase === "running"} />
						</>
					)
				) : localJob && !rowBusy ? (
					<span className="inline-flex items-center gap-1 rounded-md border border-accent-8/30 bg-accent-9/20 px-2 py-0.5 text-10px text-accent-11">
						<Loader2 size={10} className="animate-spin" />
						{localJob.chunksTotal > 0
							? tp("sourcesTab.transcriber.onDeviceCount", { done: localJob.chunksDone, total: localJob.chunksTotal })
							: tp("sourcesTab.transcriber.onDevice")}
					</span>
				) : effectiveUrl ? (
					<TranscribeButton
						url={effectiveUrl}
						parts={parts ?? undefined}
						totalDurationSec={totalDurationSec}
						mediaType={mediaType}
						existingStatus={existingStatus}
						handoff={isLocalFile ? undefined : {
							tool: "source_transcribe",
							args: {
								url: effectiveUrl,
								mediaType,
								name,
								provider,
								fileId,
								// A split source: without these the cloud run would only
								// transcribe the part `url` points at.
								...(manifestParts && manifestParts.length > 1
									? { parts: manifestParts, totalDurationSec }
									: {}),
							},
						}}
						completedChunks={localResume?.chunksDone}
						completedChunksTotal={localResume?.chunksTotal}
						loadResume={loadResume}
						onComplete={handleComplete}
						onError={handleError}
						onChunkComplete={handleChunkProgress}
						onBusyChange={
							isLocalFile
								? (busy) => {
										setRowBusy(busy);
										if (busy) beginLocalTranscribeJob(fileId);
										else endLocalTranscribeJob(fileId);
									}
								: undefined
						}
						onCloudJob={(jobId) => {
							void handleTranscribeCloud(jobId);
						}}
						deviceOff={phone}
						compact
					/>
				) : null}

				{/* Desktop fallback: if in-browser transcription failed (e.g. the model
            couldn't load), offer the cloud worker as a backup. */}
				{!preferCloud && !isLocalFile && existingStatus === "failed" && (
					<button
						type="button"
						disabled={cloudPhase === "dispatching" || cloudPhase === "running"}
						onClick={(e) => {
							e.stopPropagation();
							void handleTranscribeCloud();
						}}
						className="inline-flex items-center gap-1 rounded-md border text-10px px-2 py-0.5 transition-colors bg-indigo-9/20 text-indigo-11 border-indigo-8/30 hover:bg-indigo-10/30 disabled:opacity-70"
						title={tp("contentPipelines.transcriber.cloudInsteadTitle")}
					>
						<Cloud size={10} />
						{cloudPhase === "dispatching" || cloudPhase === "running"
							? tp("sourcesTab.transcriber.transcribing")
							: tp("sourcesTab.transcriber.tryCloud")}
					</button>
				)}

				{(existingStatus === "done" || (result?.words.length ?? 0) > 0) &&
					onViewTranscript && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								onViewTranscript(result);
							}}
							className="inline-flex items-center gap-1 rounded-md border text-10px px-2 py-0.5 transition-colors bg-background-tertiary text-text-secondary border-border hover:bg-background-elevated hover:text-text-primary"
							title={tp("contentPipelines.transcriber.viewTranscriptTitle")}
						>
							<FileText size={10} />
							{tp("contentPipelines.transcriber.viewTranscript")}
						</button>
					)}

				{existingStatus === "done" && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							void deleteTranscriptEdits(transcriptEditSourceType(provider), fileId);
							setResult(null);
							setExistingStatus("none");
							setCloudPhase("idle");
							setCloudMessage("");
							checkedRef.current = false;
						}}
						className="inline-flex items-center gap-1 rounded-md border text-10px px-2 py-0.5 transition-colors bg-background-tertiary text-text-muted border-border hover:bg-amber-10/10 hover:text-amber-11 hover:border-amber-8/30"
						title={tp("contentPipelines.transcriber.retranscribeTitle")}
					>
						{tp("contentPipelines.transcriber.retranscribe")}
					</button>
				)}
			</div>
			{showVision ? (
				<form
					className="mt-1 flex items-center gap-1"
					onSubmit={(e) => {
						e.preventDefault();
						e.stopPropagation();
						const q = visionQuery.trim();
						if (!q) return;
						visionSearchSeq.current += 1;
						const seq = visionSearchSeq.current;
						const current = () => seq === visionSearchSeq.current;
						setVisionSearchNote("");
						setVisionHits([]);
						// A file from This computer is searched in this browser: the
						// transcript for what is said, the local index for what is seen.
						if (provider === "Local") {
							void import("../services/local-vision")
								.then(({ searchLocalVision }) => searchLocalVision(fileId, q))
								.then((found) => {
									if (!current()) return;
									setVisionHits([...found.spoken, ...found.visual]);
									if (found.note) setVisionSearchNote(found.note);
									else if (!found.spoken.length && !found.visual.length) setVisionSearchNote(tp("sourcesTab.transcriber.noMatches"));
								})
								.catch((err: unknown) => {
									if (current()) setVisionSearchNote(err instanceof Error ? err.message : tp("sourcesTab.transcriber.searchFailed"));
								});
							return;
						}
						void searchCloudFile(
								{ q, provider, fileId },
								{ current, onHits: setVisionHits, onNote: setVisionSearchNote },
							).catch(() => {
							if (current()) setVisionSearchNote(tp("sourcesTab.transcriber.searchFailed"));
						});
					}}
				>
					<input
						value={visionQuery}
						onChange={(e) => setVisionQuery(e.target.value)}
						onClick={(e) => e.stopPropagation()}
						placeholder={
							provider === "Local" ? tp("sourcesTab.transcriber.searchLocalPlaceholder") : tp("sourcesTab.transcriber.searchCloudPlaceholder")
						}
						aria-label={tp("sourcesTab.transcriber.searchInside", { name })}
						className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-0.5 text-10px text-text-primary"
					/>
					<button
						type="submit"
						className="rounded-md border border-border px-2 py-0.5 text-10px text-text-secondary"
					>
						{tp("sourcesTab.transcriber.search")}
					</button>
					{onFindSimilar && provider !== "Local" ? (
						<FindSimilarButton
							onClick={onFindSimilar}
							active={findSimilarOpen}
						/>
					) : null}
				</form>
			) : null}
			{visionSearchNote ? (
				<p className="mt-1 text-10px text-text-muted">{visionSearchNote}</p>
			) : null}
			{visionHits.length > 0 ? (
				<MomentList
					moments={visionHits.map(fileHitRow)}
					onJump={onSeek ? (hit) => onSeek(hit.t0) : undefined}
					label={tp("sourcesTab.transcriber.matchesIn", { name })}
					className="mt-1"
				/>
			) : null}
			{parts && (
				<p className="mt-1 text-10px text-text-muted">
					{totalDurationSec
						? tp("contentPipelines.transcriber.splitSourceWithTotal", { count: parts.length, total: formatDuration(totalDurationSec) })
						: tp("contentPipelines.transcriber.splitSource", { count: parts.length })}
					{totalBytes ? ` · ${formatSize(totalBytes)}` : ""}
				</p>
			)}
			{partsUnplayable && (
				<p className="mt-1 text-10px text-amber-11">
					{tp("contentPipelines.transcriber.partsUnplayable")}
				</p>
			)}
			{cloudMessage &&
				(cloudPhase === "running" ||
					cloudPhase === "error" ||
					(cloudChunks?.total ?? 0) > 0) && (
					<p
						className={`mt-1 text-10px ${cloudPhase === "error" ? "text-red-11" : "text-indigo-11"}`}
					>
						{cloudMessage}
					</p>
				)}
			{cloudJobId &&
				(cloudPhase === "running" ||
					cloudPhase === "paused" ||
					cloudPhase === "dispatching") && (
					<div className="mt-1 flex gap-1">
						<button
							type="button"
							className="rounded-md border text-10px px-2 py-0.5 bg-background-tertiary text-text-secondary border-border"
							onClick={(e) => {
								e.stopPropagation();
								const action = cloudPhase === "paused" ? "resume" : "pause";
								void fetch(
									`/api/mcp/jobs/${encodeURIComponent(cloudJobId)}/${action}`,
									{
										method: "POST",
										credentials: "same-origin",
									},
								).then(() => {
									if (action === "resume") {
										setCloudPhase("running");
										void handleTranscribeCloud(cloudJobId);
									}
								});
							}}
						>
							{cloudPhase === "paused" ? tp("contentPipelines.transcriber.resume") : tp("contentPipelines.transcriber.pause")}
						</button>
						<button
							type="button"
							className="rounded-md border text-10px px-2 py-0.5 bg-background-tertiary text-text-secondary border-border hover:text-red-11"
							onClick={(e) => {
								e.stopPropagation();
								void fetch(
									`/api/mcp/jobs/${encodeURIComponent(cloudJobId)}?cascade=0`,
									{
										method: "DELETE",
										credentials: "same-origin",
									},
								);
								if (cloudPollRef.current)
									window.clearTimeout(cloudPollRef.current);
								setCloudPhase("idle");
								setCloudJobId(null);
								setCloudMessage(tp("contentPipelines.transcriber.cancelled"));
							}}
						>
							{tp("contentPipelines.transcriber.cancel")}
						</button>
					</div>
				)}
			{cloudChunks && cloudChunks.total > 0 && existingStatus !== "done" && (
				<TranscribeChunkBar done={cloudChunks.done} total={cloudChunks.total} />
			)}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Add-source controls (Connect HighLevel)                            */
/* ------------------------------------------------------------------ */

interface PickerGhlLocation {
	id: string;
	name: string;
	companyId: string;
	activated: boolean;
	hasRealToken: boolean;
}

interface PickerGhlConnection {
	id: string;
	companyId: string;
	userType: string;
	hasRealToken: boolean;
}

/**
 * Inline "Add source" controls for the drawer Sources tab. Lets the user
 * connect additional HighLevel locations without leaving the editor,
 * mirroring the Integrations page flow:
 *   - HighLevel: two-phase — if the user has a company connection, show a
 *     sub-account picker with per-location Activate; otherwise open OAuth.
 */
const AddSourceSection: React.FC<{
	userId?: string | null;
	onGhlActivated: () => void;
}> = ({ userId, onGhlActivated }) => {
	const t = useTranslations("pipelineSources.sourcesTab.addSource");
	const [ghlLoading, setGhlLoading] = useState(false);
	const [ghlError, setGhlError] = useState<string | null>(null);
	const [connections, setConnections] = useState<PickerGhlConnection[] | null>(
		null,
	);
	const [locations, setLocations] = useState<PickerGhlLocation[]>([]);
	const [activating, setActivating] = useState<Set<string>>(new Set());

	const fetchLocations = useCallback(async () => {
		if (!userId) return;
		setGhlLoading(true);
		setGhlError(null);
		try {
			const res = await fetch("/api/ghl/locations/list", { credentials: "same-origin" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as {
				connections: PickerGhlConnection[];
				locations: PickerGhlLocation[];
			};

			if (data.connections.length === 0) {
				window.open(
					"/api/ghl/auth/start",
					"_blank",
					"noopener,noreferrer",
				);
				return;
			}

			setConnections(data.connections);
			setLocations(data.locations);
		} catch (err) {
			setGhlError(err instanceof Error ? err.message : t("failedToLoad"));
		} finally {
			setGhlLoading(false);
		}
	}, [userId, t]);

	const activateLocation = useCallback(
		async (loc: PickerGhlLocation) => {
			if (!userId) return;
			const conn = connections?.find((c) => c.companyId === loc.companyId);
			if (!conn) return;

			setActivating((prev) => new Set(prev).add(loc.id));
			setGhlError(null);
			try {
				const res = await fetch("/api/ghl/locations/activate", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "same-origin",
					body: JSON.stringify({
						locationId: loc.id,
						connectionId: conn.id,
					}),
				});
				if (!res.ok) {
					const data = (await res.json()) as { error?: string };
					throw new Error(data.error ?? `HTTP ${res.status}`);
				}
				setLocations((prev) =>
					prev.map((l) =>
						l.id === loc.id ? { ...l, activated: true, hasRealToken: true } : l,
					),
				);
				onGhlActivated();
			} catch (err) {
				setGhlError(err instanceof Error ? err.message : t("activationFailed"));
			} finally {
				setActivating((prev) => {
					const next = new Set(prev);
					next.delete(loc.id);
					return next;
				});
			}
		},
		[userId, connections, onGhlActivated, t],
	);

	if (!userId) return null;

	return (
		<div
			data-tour="storage-connect"
			className="border-t border-border px-3 py-3 space-y-2"
		>
			<p className="text-10px font-semibold text-text-muted uppercase tracking-wider">
				{t("title")}
			</p>

			<div className="flex flex-wrap gap-1.5">
				{userId && (
					<button
						type="button"
						onClick={fetchLocations}
						disabled={ghlLoading}
						className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-border bg-background-tertiary text-11px text-text-secondary hover:text-text-primary hover:border-emerald-8/50 transition-colors disabled:opacity-60"
					>
						{ghlLoading ? (
							<RefreshCw size={12} className="animate-spin" />
						) : (
							<Plus size={12} className="text-emerald-11" />
						)}
						{t("connectHighLevel")}
					</button>
				)}
			</div>

			{userId && <ShareLinkAdd />}

			{/* HighLevel sub-account picker */}
			{connections && (
				<div className="rounded-md border border-border bg-background-tertiary p-2 space-y-1.5">
					<div className="flex items-center justify-between">
						<span className="text-10px font-medium text-text-secondary">
							{t("selectSubAccounts")}
						</span>
						<button
							type="button"
							onClick={() => {
								setConnections(null);
								setLocations([]);
								setGhlError(null);
							}}
							className="text-text-muted hover:text-text-primary transition-colors"
							title={t("close")}
						>
							<X size={12} />
						</button>
					</div>

					{locations.length === 0 ? (
						<p className="text-10px text-text-muted">
							{t("noSubAccounts")}
						</p>
					) : (
						<ul className="flex flex-col gap-1">
							{locations.map((loc) => (
								<li
									key={loc.id}
									className="flex items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5"
								>
									<div className="flex items-center gap-1.5 min-w-0">
										<span
											className={`w-1.5 h-1.5 rounded-full shrink-0 ${
												loc.hasRealToken
													? "bg-emerald-9"
													: loc.activated
														? "bg-amber-9"
														: "bg-text-muted"
											}`}
										/>
										<div className="min-w-0">
											<p className="text-11px text-text-primary truncate">
												{loc.name}
											</p>
											<p className="text-9px text-text-muted font-mono truncate">
												{loc.id}
											</p>
										</div>
									</div>
									{loc.hasRealToken ? (
										<span className="text-10px text-emerald-11 font-medium shrink-0">
											{t("connected")}
										</span>
									) : (
										<button
											type="button"
											onClick={() => activateLocation(loc)}
											disabled={activating.has(loc.id)}
											className="text-10px px-2 py-1 rounded bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 shrink-0"
										>
											{activating.has(loc.id) ? t("activating") : t("activate")}
										</button>
									)}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{ghlError && <p className="text-10px text-red-11">{ghlError}</p>}
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Props                                                              */
/* ------------------------------------------------------------------ */

export interface PipelineSourcesTabProps {
	/** Pipeline being edited. */
	pipelineId?: string;
	/** The files this pipeline has selected. */
	selectedFiles: Record<string, SelectedFile>;
	onSelectedFilesChange: (files: Record<string, SelectedFile>) => void;
	/** Transcript data from parent (to show transcription status inline) */
	fileTranscripts?: Record<string, FileTranscriptData>;
	/** Callback when a file finishes transcription */
	onTranscriptReady?: (
		fileId: string,
		result: TranscriptResult,
		clipAnalysis?: {
			status: string;
			clips: unknown[];
			chunks_done?: number;
			chunks_total?: number;
		},
	) => void;
	/**
	 * Someone else's shared pipeline. Show only sources selected on it, not the
	 * owner's private library of files, feeds or sites.
	 */
	restrictToSelection?: boolean;
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export const PipelineSourcesTab: React.FC<PipelineSourcesTabProps> = ({
	pipelineId,
	selectedFiles,
	onSelectedFilesChange,
	fileTranscripts = {},
	onTranscriptReady,
	restrictToSelection = false,
}) => {
	const t = useTranslations("pipelineSources.sourcesTab.main");
	// Data sources
	const { locations: ghlLocs, refresh: refreshGhl } = useGhlLocations(
		"/api/ghl/locations/mine",
	);

	// Editor context (user id) injected by the editor host.
	const cloudSources = useMemo(() => getCloudSources(), []);
	const connectUserId = cloudSources?.userId ?? null;

	/** What generation uses: this pipeline's selected files. */
	const effectiveFiles = selectedFiles;
	const sharedFileGroups = useMemo<SourceEntry[]>(() => {
		const groups = new Map<string, SourceEntry>();
		for (const file of Object.values(effectiveFiles)) {
			if (file.provider === "Rss" || file.provider === "Website") continue;
			// A file from a provider no longer offered is skipped.
			if (
				file.provider !== "HighLevel" &&
				file.provider !== "SharedStorage" &&
				file.provider !== "Share"
			) {
				continue;
			}
			if (groups.has(file.sourceId)) continue;
			groups.set(file.sourceId, {
				id: file.sourceId,
				provider: file.provider,
				accountName:
					file.provider === "Share" ? SHARED_LINK_LABEL : file.provider,
				isReal: true,
			});
		}
		return [...groups.values()];
	}, [effectiveFiles]);
	// HighLevel / My Files stay as top-level accordion rows.
	const isGuest = useUIStore((s) => s.sessionMode === "guest");
	// The Claude artifact cannot reach other sites, so links, feeds and websites would only fail there.
	const inArtifact = isClaudeArtifact();
	// Pasted shared links, each a source whose files can be ticked one by one.
	const [shareLinks, setShareLinks] = useState<SavedShareLinkRow[]>([]);
	const [shareLinksReload, setShareLinksReload] = useState(0);
	useEffect(() => {
		const bump = () => setShareLinksReload((n) => n + 1);
		window.addEventListener(LIBRARY_MEDIA_CHANGED, bump);
		return () => window.removeEventListener(LIBRARY_MEDIA_CHANGED, bump);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: shareLinksReload is the trigger.
	useEffect(() => {
		if (!connectUserId || isGuest) return;
		let cancelled = false;
		fetch("/api/share-links", { credentials: "same-origin" })
			.then((r) => (r.ok ? r.json() : null))
			.then((data: { links?: SavedShareLinkRow[] } | null) => {
				if (!cancelled && data?.links) setShareLinks(data.links);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [connectUserId, isGuest, shareLinksReload]);
	// My Files names the folder it shows when the person chose one of their own.
	const myFilesHome = useMyFilesHomeLabel(!isGuest);
	const fileSources = useMemo<SourceEntry[]>(() => {
		const ghlSrc: SourceEntry[] = ghlLocs.map((l) => ({
			id: l.location_id,
			provider: "HighLevel" as const,
			accountName: l.location_name,
			isReal: true,
		}));

		const sharedSrc: SourceEntry[] = [
			{
				id: "__shared_storage__",
				provider: "SharedStorage" as const,
				accountName: "My Files",
				isReal: true,
			},
		];

		// A guest has this computer and nothing else; the cloud sources come
		// with a free account (the line under the list says so).
		const shareSrc: SourceEntry[] = shareLinks.map((l) => ({
			id: `${SHARE_SOURCE_PREFIX}${l.id}`,
			provider: "Share" as const,
			accountName: `${l.title || l.url} · ${l.providerLabel}`,
			isReal: true,
		}));

		if (isGuest) return [LOCAL_SOURCE];
		return [LOCAL_SOURCE, ...ghlSrc, ...sharedSrc, ...shareSrc];
	}, [ghlLocs, isGuest, shareLinks]);

	/** A source's name as shown: the built-in sources in the reader's language. */
	const accountLabel = (provider: string, name: string) =>
		provider === "Local"
			? t("thisComputer")
			: provider === "SharedStorage" && name === "My Files"
				? myFilesHome
					? `${t("myFiles")} · ${myFilesHome}`
					: t("myFiles")
				: provider === "Share" && name === SHARED_LINK_LABEL
					? t("sharedLink")
					: name;

	const [preview, setPreview] = useState<SourcePreviewSession | null>(null);
	const handleTranscriptReady = (
		fileId: string,
		result: TranscriptResult,
		clipAnalysis?: {
			status: string;
			clips: unknown[];
			chunks_done?: number;
			chunks_total?: number;
		},
	) => {
		onTranscriptReady?.(fileId, result, clipAnalysis);
		setPreview((current) =>
			current?.file.fileId === fileId
				? {
						...current,
						transcript: { text: result.text, words: result.words ?? [] },
					}
				: current,
		);
	};

	// ── Sharing one file with another user ─────────────────────────────
	// A file has no row of its own until it is shared (HighLevel files are
	// listed live), so the whole reference travels to the share endpoint, which
	// catalogs it after checking the sharer could already reach it.
	const [shareTarget, setShareTarget] = useState<ShareFileRef | null>(null);
	/** This computer: the file whose data export dialog is open. */
	const [exportTarget, setExportTarget] = useState<{ fileId: string; name: string } | null>(null);
	const [cloudExportTarget, setCloudExportTarget] = useState<CloudExportFile | null>(null);
	const importInputRef = useRef<HTMLInputElement | null>(null);
	const [importing, setImporting] = useState(false);
	const [importNote, setImportNote] = useState<string | null>(null);
	const sharedWithMe = useSharedWithMe();
	const [showSharedWithMe, setShowSharedWithMe] = useState(true);

	const shareRefFor = useCallback(
		(provider: string, sourceId: string, item: SourceItem): ShareFileRef => ({
			provider,
			sourceId,
			fileId: item.id,
			name: item.name,
			contentType: item.contentType ?? null,
			sizeBytes: item.size ?? null,
		}),
		[],
	);

	// ── Search across every source at once ─────────────────────────────
	// A non-empty query replaces the accordion with a flat result list, because
	// "which source is it in" is the question search exists to avoid answering.
	const [searchQuery, setSearchQuery] = useState("");
	const [viewMode, setViewMode] = useState<SourceViewMode>("list");
	const [fileMatch, setFileMatch] = useState<FileMatch | null>(null);
	// A filter is about one search's files; a new search starts with all of them.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the query is the trigger.
	useEffect(() => setFileMatch(null), [searchQuery]);
	const search = useSourceSearch(searchQuery, { local: true, possible: true, ...(fileMatch ? { fileMatch } : {}) });

	// ── Moments and Find similar ───────────────────────────────────────
	// A search row's "N moments" opens where in the file the query matched,
	// and Find similar opens one panel at a time, under the row (or the file's
	// own search box) that asked. A moment plays its file from its start.
	const [openMoments, setOpenMoments] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [similar, setSimilar] = useState<SimilarRequest | null>(null);
	// Where the preview last was in each file (`provider::fileId`), so Find
	// similar in a file's search box asks about the moment on screen.
	const playheads = useRef(new Map<string, number>());

	const toggleMoments = useCallback((hitKey: string) => {
		setOpenMoments((open) => {
			const next = new Set(open);
			if (next.has(hitKey)) next.delete(hitKey);
			else next.add(hitKey);
			return next;
		});
	}, []);

	const toggleSimilar = useCallback((next: SimilarRequest) => {
		setSimilar((open) => (open && sameSimilar(open, next) ? null : next));
	}, []);

	const isSimilarOpen = (
		at: Pick<SimilarRequest, "list" | "from" | "provider" | "fileId">,
	) => similar !== null && sameSimilar(similar, at);

	/** Opens `file` in the preview from `sec` (seconds on its clock). */
	const previewAt = useCallback(
		(file: SourcePreviewFile, siblings: SourcePreviewFile[], sec: number) => {
			if (!canPreviewSourceFile(file)) return;
			setPreview({ ...openSourcePreview(file, siblings), startSec: sec });
		},
		[],
	);

	/** The open Find similar panel, placed by the row that asked for it. */
	const similarPanel = (className: string) =>
		similar ? (
			<FindSimilarPanel
				target={similar}
				onJump={(m) => previewAt(momentPreviewFile(m), [], m.t0)}
				onClose={() => setSimilar(null)}
				className={className}
			/>
		) : null;
	const underRowClass =
		viewMode === "list" ? "ml-7 mb-1" : "col-span-full ml-1 mb-1";

	// UI state
	const [expandedSourceId, setExpandedSourceId] = useState("");
	const [browseItems, setBrowseItems] = useState<SourceItem[]>([]);
	const [browsing, setBrowsing] = useState(false);

	// "This computer" changes outside the browse cycle (a drop, a picker), so
	// the open list follows the store.
	useEffect(() => {
		if (expandedSourceId !== LOCAL_SOURCE_ID) return;
		return subscribeLocalSources(() => {
			void listLocalSources().then(async (rows) => {
				const items = rows.map(localSourceItem);
				await Promise.all(
					items.map(async (item) => {
						item.url = (await localSourceUrl(item.id)) ?? undefined;
					}),
				);
				setBrowseItems(items);
			});
		});
	}, [expandedSourceId]);
	const [folderStack, setFolderStack] = useState<
		{ id: string; name: string }[]
	>([]);
	// The folder currently being browsed within the expanded source. Empty string
	// means the source root (the location/user root for GHL/shared).
	const [currentFolderId, setCurrentFolderId] = useState("");

	const visionWatch = useMemo(() => {
		const seen = new Set<string>();
		const out: Array<{ provider: string; fileId: string }> = [];
		const add = (provider: string, fileId: string) => {
			const k = `${provider}::${fileId}`;
			if (!provider || !fileId || seen.has(k)) return;
			seen.add(k);
			out.push({ provider, fileId });
		};
		for (const f of Object.values(effectiveFiles)) add(f.provider, f.fileId);
		const expanded = fileSources.find((s) => s.id === expandedSourceId);
		if (expanded) {
			for (const item of browseItems) {
				if (item.type === "file") add(expanded.provider, item.id);
			}
		}
		for (const hit of search.hits) add(hit.provider, hit.item.id);
		return out;
	}, [
		effectiveFiles,
		fileSources,
		expandedSourceId,
		browseItems,
		search.hits,
	]);
	const {
		statuses: visionStatuses,
		byKey: visionByKey,
		needsWorker,
		refresh: refreshVisionStatuses,
	} = useSourceVisionStatuses(visionWatch);

	const searchHits = useMemo(
		() =>
			clusterSortFiles(
				restrictToSelection
					? search.hits.filter((hit) =>
							Object.values(effectiveFiles).some(
								(file) =>
									file.fileId === hit.item.id && file.provider === hit.provider,
							),
						)
					: search.hits,
				(hit) => ({
					provider: hit.provider,
					fileId: hit.item.id,
					name: hit.item.name,
				}),
				visionStatuses,
			),
		[search.hits, visionStatuses, restrictToSelection, effectiveFiles],
	);

	// Auto-expand the first file source once. Do not re-open when the user collapses (expandSource sets
	// expandedSourceId to ""). If the expanded source disappears, pick a replacement.
	const didAutoExpandRef = useRef(false);
	// The source opened here, until its files are listed. A click lists them in
	// expandSource; without this the source opened for the user read "No files
	// found" until it was closed and opened again.
	const [autoBrowse, setAutoBrowse] = useState<{ id: string; provider: string } | null>(null);
	// The groups on screen: a viewer of a shared pipeline sees the groups of its
	// selected files, which are the owner's accounts and not the viewer's own.
	// Checked against the viewer's own sources, the owner's HighLevel group was
	// replaced the moment it was opened, so it never opened.
	const shownSources = restrictToSelection ? sharedFileGroups : fileSources;
	useEffect(() => {
		if (shownSources.length === 0) return;
		if (!didAutoExpandRef.current) {
			setExpandedSourceId(shownSources[0].id);
			// A viewer's list is the selection itself: nothing to read from the provider.
			if (!restrictToSelection) setAutoBrowse({ id: shownSources[0].id, provider: shownSources[0].provider });
			didAutoExpandRef.current = true;
			return;
		}
		if (
			expandedSourceId &&
			!shownSources.some((s) => s.id === expandedSourceId)
		) {
			setExpandedSourceId(shownSources[0].id);
			if (!restrictToSelection) setAutoBrowse({ id: shownSources[0].id, provider: shownSources[0].provider });
		}
	}, [shownSources, expandedSourceId, restrictToSelection]);

	// Unified browse across GHL location / shared storage. Returns the
	// items in the requested folder (empty string = source root).
	const browseSource = useCallback(
		async (
			provider: string,
			srcId: string,
			folderId: string,
			// Ask the provider now. A HighLevel folder is otherwise answered
			// from the server's own index of it for a few minutes.
			fresh = false,
		): Promise<SourceItem[]> => {
			try {
				if (provider === "Local") {
					const rows = await listLocalSources();
					const items = rows.map(localSourceItem);
					// Each file gets a blob: URL so preview, transcription and the
					// timeline read it like any other source.
					await Promise.all(
						items.map(async (item) => {
							item.url = (await localSourceUrl(item.id)) ?? undefined;
						}),
					);
					return items;
				}
				if (provider === "Share") {
					const params = new URLSearchParams({ id: srcId.slice(SHARE_SOURCE_PREFIX.length), path: folderId || "" });
					const res = await fetch(`/api/share-links/files?${params}`, { credentials: "same-origin" });
					if (!res.ok) return [];
					const data = (await res.json()) as { items?: SourceItem[] };
					return data.items ?? [];
				}
				if (provider === "HighLevel") {
					const { items } = await fetchAllBrowsePages<SourceItem>(
						(offset, limit) => {
							const params = new URLSearchParams({
								location_id: srcId,
								limit: String(limit),
								offset: String(offset),
							});
							if (folderId) params.set("parent_id", folderId);
							if (fresh && offset === 0) params.set("refresh", "1");
							return `/api/ghl/media/browse?${params}`;
						},
					);
					return items;
				}
				if (provider === "SharedStorage") {
					const { items } = await fetchAllBrowsePages<SourceItem>(
						(offset, limit) => {
							const params = new URLSearchParams({
								limit: String(limit),
								offset: String(offset),
							});
							if (folderId) params.set("parent_id", folderId);
							if (fresh && offset === 0) params.set("refresh", "1");
							return `/api/ghl/media/browse-shared?${params}`;
						},
					);
					return items;
				}
			} catch {
				/* fall through to empty */
			}
			return [];
		},
		[],
	);

	useEffect(() => {
		if (!autoBrowse) return;
		let stale = false;
		setFolderStack([]);
		setCurrentFolderId("");
		setBrowsing(true);
		void browseSource(autoBrowse.provider, autoBrowse.id, "")
			.then((items) => {
				if (stale) return;
				setBrowseItems(items);
				setBrowsing(false);
				setAutoBrowse(null);
			})
			.catch(() => {
				if (!stale) setBrowsing(false);
			});
		return () => {
			stale = true;
		};
	}, [autoBrowse, browseSource]);

	// Navigate to a specific folder within the expanded source, updating the
	// breadcrumb stack and current folder.
	const navigateTo = useCallback(
		async (
			provider: string,
			srcId: string,
			folderId: string,
			stack: { id: string; name: string }[],
		) => {
			setAutoBrowse(null);
			setFolderStack(stack);
			setCurrentFolderId(folderId);
			setBrowsing(true);
			try {
				setBrowseItems(await browseSource(provider, srcId, folderId));
			} finally {
				setBrowsing(false);
			}
		},
		[browseSource],
	);

	// Re-fetch the folder currently in view from the provider itself (after an
	// upload or a new folder, and on the Refresh button).
	const refreshCurrentFolder = useCallback(
		async (provider: string, srcId: string) => {
			setBrowsing(true);
			try {
				setBrowseItems(await browseSource(provider, srcId, currentFolderId, true));
			} finally {
				setBrowsing(false);
			}
		},
		[browseSource, currentFolderId],
	);

	const moveControl = useCallback(
		(args: {
			provider: string;
			sourceId: string;
			sourceName: string;
			fileId: string;
			fileName: string;
			currentFolderId?: string;
		}) => {
			if (
				args.provider !== "HighLevel" &&
				args.provider !== "SharedStorage"
			) {
				return undefined;
			}
			return (
				<MoveSourceFileButton
					provider={args.provider as CloudSourceProvider}
					sourceId={
						args.provider === "SharedStorage" ? "__shared_storage__" : args.sourceId
					}
					sourceName={args.sourceName}
					fileId={args.fileId}
					fileName={args.fileName}
					currentFolderId={args.currentFolderId}
					onMoved={(renamed) => {
						// A HighLevel move gives the file a new id and URL. The saved
						// selections were repointed on the server; this copy must
						// follow or the next save writes the old id back.
						if (renamed && Object.keys(renamed).length) {
							const swap = (files: Record<string, SelectedFile>) => {
								let changed = false;
								const next: Record<string, SelectedFile> = {};
								for (const [key, file] of Object.entries(files)) {
									const from = JSON.stringify([key, file]);
									let to = from;
									for (const [oldRef, newRef] of Object.entries(renamed)) {
										// Same rule as replace_storage_ref: `a.mp4` is not `a.mp4.bak`.
										const exact = new RegExp(
											`${oldRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9._~%/ ()-])`,
											"g",
										);
										to = to.replace(exact, () => newRef);
									}
									if (to !== from) changed = true;
									const [k, f] = JSON.parse(to) as [string, SelectedFile];
									next[k] = f;
								}
								return changed ? next : null;
							};
							const pipelineNext = swap(selectedFiles);
							if (pipelineNext) onSelectedFilesChange(pipelineNext);
						}
						void refreshCurrentFolder(args.provider, args.sourceId);
					}}
				/>
			);
		},
		[
			refreshCurrentFolder,
			selectedFiles,
			onSelectedFilesChange,
		],
	);

	// Browse when a source is expanded
	const expandSource = useCallback(
		async (srcId: string, provider: string) => {
			if (expandedSourceId === srcId) {
				setExpandedSourceId("");
				return;
			}
			setAutoBrowse(null);
			setExpandedSourceId(srcId);
			setFolderStack([]);
			setCurrentFolderId("");
			setBrowseItems([]);

			setBrowsing(true);
			try {
				setBrowseItems(await browseSource(provider, srcId, ""));
			} catch {
				setBrowseItems([]);
			} finally {
				setBrowsing(false);
			}
		},
		[expandedSourceId, browseSource],
	);

	// ── Upload / folder-creation ──────────────────────────────────────
	const uploadInputRef = useRef<HTMLInputElement | null>(null);
	const uploadTargetRef = useRef<{ provider: string; sourceId: string } | null>(
		null,
	);
	const [uploading, setUploading] = useState(false);
	const [uploadStatus, setUploadStatus] = useState<string | null>(null);
	const [mutationError, setMutationError] = useState<string | null>(null);
	const [creatingFolderFor, setCreatingFolderFor] = useState<string | null>(
		null,
	);
	const [newFolderName, setNewFolderName] = useState("");
	const [savingFolder, setSavingFolder] = useState(false);
	const [deleting, setDeleting] = useState<Set<string>>(new Set());

	const handleUploadFiles = useCallback(
		async (fileList: FileList | null) => {
			const target = uploadTargetRef.current;
			if (!fileList || fileList.length === 0 || !target) return;
			setUploading(true);
			setMutationError(null);
			const newlySelected: Record<string, SelectedFile> = {};
			try {
				// This computer: the files are kept in this browser, not uploaded.
				if (target.provider === "Local") {
					const { skipped } = await addLocalFiles(Array.from(fileList));
					if (skipped.length) setMutationError(skipped.join("; "));
					await refreshCurrentFolder(target.provider, target.sourceId);
					return;
				}
				for (const file of Array.from(fileList)) {
					try {
						const uploaded = await uploadToSource({
							provider: target.provider as SourceProvider,
							sourceId: target.sourceId,
							parentFolderId: currentFolderId,
							file,
							onProgress: (msg) => setUploadStatus(msg),
						});
						const n = normalizeSelectedFileSource(
							target.provider,
							target.sourceId,
							uploaded.url,
						);
						newlySelected[
							selectedFileCompositeKey(n.sourceId, uploaded.fileId)
						] = {
							fileId: uploaded.fileId,
							sourceId: n.sourceId,
							provider: n.provider,
							name: uploaded.name,
							url: uploaded.url,
							contentType: uploaded.contentType,
							parts: uploaded.parts,
							totalDurationSec: uploaded.totalDurationSec,
						};
					} catch (err) {
						setMutationError(
							err instanceof Error ? err.message : t("uploadFailed"),
						);
					}
				}
				if (Object.keys(newlySelected).length > 0) {
					onSelectedFilesChange({ ...selectedFiles, ...newlySelected });
				}
				await refreshCurrentFolder(target.provider, target.sourceId);
			} finally {
				setUploading(false);
				setUploadStatus(null);
				uploadTargetRef.current = null;
				if (uploadInputRef.current) uploadInputRef.current.value = "";
			}
		},
		[
			currentFolderId,
			refreshCurrentFolder,
			selectedFiles,
			onSelectedFilesChange,
			pipelineId,
			t,
		],
	);

	/** "Add files" on This computer: the native picker keeps handles; otherwise the input copies. */
	const addFromThisComputer = useCallback(
		async (sourceId: string) => {
			setMutationError(null);
			if (!canPickLocalHandles()) {
				uploadTargetRef.current = { provider: "Local", sourceId };
				uploadInputRef.current?.click();
				return;
			}
			setUploading(true);
			try {
				await pickLocalFiles();
				await refreshCurrentFolder("Local", sourceId);
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : t("couldNotAddFiles"));
			} finally {
				setUploading(false);
			}
		},
		[refreshCurrentFolder, t],
	);

	/** "Import data" on This computer: one or more export zips, each put back on its file. */
	const importDataZips = useCallback(
		async (files: FileList | null, sourceId: string) => {
			const zips = Array.from(files ?? []);
			if (importInputRef.current) importInputRef.current.value = "";
			if (!zips.length) return;
			setMutationError(null);
			setImportNote(null);
			setImporting(true);
			const done: string[] = [];
			const failed: string[] = [];
			try {
				const { importLocalSourceBundle } = await import("../services/local-source-bundle");
				for (const zip of zips) {
					try {
						const result = await importLocalSourceBundle(zip);
						const what = result.sections.length ? result.sections.join(", ") : "the video";
						done.push(`${result.name}: ${result.addedFile && result.sections.length ? `video, ${what}` : what}`);
					} catch (err) {
						failed.push(err instanceof Error ? err.message : t("couldNotImport", { name: zip.name }));
					}
				}
				await refreshCurrentFolder("Local", sourceId);
			} finally {
				setImporting(false);
			}
			if (done.length) setImportNote(t("imported", { list: done.join("; ") }));
			if (failed.length) setMutationError(failed.join(" "));
		},
		[refreshCurrentFolder, t],
	);

	const addFolderFromThisComputer = useCallback(
		async (sourceId: string) => {
			setMutationError(null);
			setUploading(true);
			try {
				const added = await pickLocalDirectory();
				if (added && added.length === 0) setMutationError(t("noMediaInFolder"));
				await refreshCurrentFolder("Local", sourceId);
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : t("couldNotAddFolder"));
			} finally {
				setUploading(false);
			}
		},
		[refreshCurrentFolder, t],
	);

	const handleCreateFolder = useCallback(
		async (provider: string, sourceId: string) => {
			const name = newFolderName.trim();
			if (!name) return;
			setSavingFolder(true);
			setMutationError(null);
			try {
				await createFolderInSource({
					provider: provider as SourceProvider,
					sourceId,
					parentFolderId: currentFolderId,
					name,
				});
				setNewFolderName("");
				setCreatingFolderFor(null);
				await refreshCurrentFolder(provider, sourceId);
			} catch (err) {
				setMutationError(
					err instanceof Error ? err.message : t("failedToCreateFolder"),
				);
			} finally {
				setSavingFolder(false);
			}
		},
		[newFolderName, currentFolderId, refreshCurrentFolder, t],
	);

	const handleDelete = useCallback(
		async (provider: string, sourceId: string, item: SourceItem) => {
			const confirmed = await askConfirm(
				item.type === "folder"
					? t("confirmDeleteFolder", { name: item.name })
					: t("confirmDeleteFile", { name: item.name }),
				"delete",
			);
			if (!confirmed) return;

			setDeleting((prev) => new Set(prev).add(item.id));
			setMutationError(null);
			try {
				if (provider === "Local") {
					await deleteLocalSource(item.id);
				} else {
					await deleteFromSource({
						provider: provider as SourceProvider,
						sourceId,
						mediaId: item.id,
						isFolder: item.type === "folder",
					});
				}
				// The bytes are gone, so the selection drops the item too.
				const key = selectedFileLookupKey(provider, sourceId, item.id);
				if (selectedFiles[key]) {
					const next = { ...selectedFiles };
					delete next[key];
					onSelectedFilesChange(next);
				}
				await refreshCurrentFolder(provider, sourceId);
			} catch (err) {
				setMutationError(
					err instanceof Error ? err.message : t("failedToDelete"),
				);
			} finally {
				setDeleting((prev) => {
					const next = new Set(prev);
					next.delete(item.id);
					return next;
				});
			}
		},
		[
			refreshCurrentFolder,
			selectedFiles,
			onSelectedFilesChange,
			t,
		],
	);

	/** Toggle a file on this pipeline's selection. */
	const toggleFile = useCallback(
		(srcId: string, provider: string, item: SourceItem) => {
			const n = normalizeSelectedFileSource(provider, srcId, item.url);
			const key = selectedFileCompositeKey(n.sourceId, item.id);

			if (selectedFiles[key]) {
				const next = { ...selectedFiles };
				delete next[key];
				onSelectedFilesChange(next);
				return;
			}

			const file: SelectedFile = {
				fileId: item.id,
				sourceId: n.sourceId,
				provider: n.provider,
				name: item.name,
				url: item.url,
				contentType: item.contentType,
			};

			onSelectedFilesChange({ ...selectedFiles, [key]: file });
		},
		[
			selectedFiles,
			onSelectedFilesChange,
			pipelineId,
			currentFolderId,
		],
	);

	/**
	 * Uploads land selected, so a batch of images can fill the kit in one drop.
	 * These two clears are the matching undo: everything, or just one source.
	 */
	const clearAllSelected = useCallback(() => {
		if (Object.keys(selectedFiles).length > 0) {
			onSelectedFilesChange({});
		}
	}, [selectedFiles, onSelectedFilesChange]);

	/** Tick (or untick) every file in the folder in view of one source. */
	const setVisibleFilesSelected = useCallback(
		(provider: string, srcId: string, items: SourceItem[], on: boolean) => {
			const next = { ...selectedFiles };
			let changed = false;
			for (const item of items) {
				if (item.type === "folder") continue;
				const key = selectedFileLookupKey(provider, srcId, item.id);
				if (on === !!next[key]) continue;
				if (on) next[key] = selectedFileFromVisibleItem(provider, srcId, item);
				else delete next[key];
				changed = true;
			}
			if (changed) onSelectedFilesChange(next);
		},
		[selectedFiles, onSelectedFilesChange],
	);

	const clearSourceSelected = useCallback(
		(srcId: string, provider: string) => {
			const nextPipeline = omitSelectedFilesForSource(selectedFiles, srcId, provider);
			if (Object.keys(nextPipeline).length !== Object.keys(selectedFiles).length) {
				onSelectedFilesChange(nextPipeline);
			}
		},
		[selectedFiles, onSelectedFilesChange],
	);

	// Count selected files for a source.
	const countForSource = (srcId: string, provider: string) =>
		Object.values(effectiveFiles).filter((f) => selectedFileBelongsToSource(f, srcId, provider)).length;

	const totalSelected = Object.keys(effectiveFiles).length;

	const renderSourceRow = (src: SourceEntry) => {
		const isExpanded = expandedSourceId === src.id;
		const srcCount = countForSource(src.id, src.provider);

		// Display files for this source
		const selectedItems: SourceItem[] = Object.values(effectiveFiles)
			.filter((file) => selectedFileBelongsToSource(file, src.id, src.provider))
			.map((file) => ({
				id: file.fileId,
				type: "file" as const,
				name: file.name,
				url: file.url,
				contentType: file.contentType,
			}));
		const rawDisplayFiles: SourceItem[] = !isExpanded
			? []
			: restrictToSelection
				? selectedItems
				: browseItems;
		// Hide chunked-source PARTS 2..N (they were uploaded with a
		// `.partNofM` suffix) and roll their bytes into part 1, which keeps the
		// original filename and stands in for the whole logical source.
		// See uploadLargeVideoInParts.
		const displayFiles = foldersBeforeFiles(
			clusterSortFiles(
				foldChunkParts(rawDisplayFiles),
				(item) =>
					item.type === "folder"
						? null
						: {
								provider: src.provider,
								fileId: item.id,
								name: item.name,
							},
				visionStatuses,
			),
		);

		return (
			<div
				key={src.id}
				className="border-b border-border last:border-b-0"
			>
				{/* Source header */}
				<div className="w-full flex items-center hover:bg-background-tertiary transition-colors">
					<button
						type="button"
						onClick={() => expandSource(src.id, src.provider)}
						className="flex-1 min-w-0 py-2.5 flex items-center gap-2 text-left px-3"
					>
						{isExpanded ? (
							<ChevronDown size={12} className="text-text-muted shrink-0" />
						) : (
							<ChevronRight size={12} className="text-text-muted shrink-0" />
						)}
						{providerIcon(src.provider)}
						<span className="min-w-0 flex-1">
							<span className="text-11px font-medium text-text-primary truncate block">
								{accountLabel(src.provider, src.accountName)}
							</span>
						</span>
						{srcCount > 0 && (
							<span className="text-10px bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-medium shrink-0">
								{srcCount}
							</span>
						)}
					</button>
					{srcCount > 0 && (
						<button
							type="button"
							onClick={() => clearSourceSelected(src.id, src.provider)}
							title={t("deselectFrom", { count: srcCount, name: accountLabel(src.provider, src.accountName) })}
							className="px-1.5 py-1 mr-1 text-10px text-text-muted hover:text-primary shrink-0"
						>
							{t("deselect")}
						</button>
					)}
				</div>

				{/* Expanded file list */}
				{isExpanded && (
					<div className="px-2 pb-2">
						{src.provider === "Share" && !restrictToSelection && (
							<ShareSourceTools
								link={shareLinks.find((l) => `${SHARE_SOURCE_PREFIX}${l.id}` === src.id)}
								files={browsing ? [] : displayFiles}
								selectedCount={
									displayFiles.filter(
										(it) =>
											it.type === "file" &&
											!!selectedFiles[selectedFileLookupKey(src.provider, src.id, it.id)],
									).length
								}
								onSelectAll={() => setVisibleFilesSelected(src.provider, src.id, displayFiles, true)}
								onClearAll={() => setVisibleFilesSelected(src.provider, src.id, displayFiles, false)}
								onAdded={() => void refreshCurrentFolder(src.provider, src.id)}
							/>
						)}
						{/* Folder breadcrumb, with a Refresh for folders read from a provider */}
						{(folderStack.length > 0 || src.provider === "HighLevel" || src.provider === "SharedStorage") && (
							<div className="flex items-center gap-1 px-2 py-1 mb-1 text-10px text-text-muted">
								{(src.provider === "HighLevel" || src.provider === "SharedStorage") && (
									<button
										type="button"
										className="order-last ml-auto flex items-center gap-1 hover:text-text-primary transition-colors disabled:opacity-50"
										title={t("refreshFolderTitle")}
										disabled={browsing}
										onClick={() => void refreshCurrentFolder(src.provider, src.id)}
									>
										<RefreshCw size={10} className={browsing ? "animate-spin" : ""} />
										{t("refresh")}
									</button>
								)}
								<button
									type="button"
									className="hover:text-text-primary transition-colors"
									onClick={() => navigateTo(src.provider, src.id, "", [])}
								>
									{t("root")}
								</button>
								{folderStack.map((f, i) => (
									<React.Fragment key={f.id}>
										<ChevronRight size={8} />
										<button
											type="button"
											className="text-text-secondary hover:text-text-primary transition-colors"
											onClick={() =>
												navigateTo(
													src.provider,
													src.id,
													f.id,
													folderStack.slice(0, i + 1),
												)
											}
										>
											{f.name}
										</button>
									</React.Fragment>
								))}
							</div>
						)}

						{/* Loading */}
						{browsing && (
							<div className="flex items-center justify-center py-4">
								<RefreshCw size={14} className="animate-spin text-text-muted" />
							</div>
						)}

						{/* Empty state */}
						{!browsing && displayFiles.length === 0 && (
							<p className="text-10px text-text-muted px-2 py-3 text-center">
								{t("noFilesFound")}
							</p>
						)}

						{/* File list */}
						{!browsing && (
							<div className={fileListClass(viewMode)}>
								{displayFiles.map((item) => {
									if (item.type === "folder") {
										const isDel = deleting.has(item.id);
										return (
											<div
												key={item.id}
												className={`w-full flex items-center rounded-md hover:bg-background-tertiary transition-colors group ${
													viewMode === "list" ? "" : "col-span-full"
												}`}
											>
												<button
													type="button"
													onClick={() =>
														navigateTo(src.provider, src.id, item.id, [
															...folderStack,
															{ id: item.id, name: item.name },
														])
													}
													className="flex items-center gap-2 px-2 py-1.5 text-left flex-1 min-w-0"
												>
													<Folder
														size={14}
														className="text-amber-11 shrink-0"
													/>
													<span className="text-11px text-text-primary truncate flex-1">
														{item.name}
													</span>
													<ChevronRight
														size={12}
														className="text-text-muted opacity-0 group-hover:opacity-100 transition-opacity"
													/>
												</button>
												{src.provider !== "Share" && (
													<button
														type="button"
														onClick={() =>
															handleDelete(src.provider, src.id, item)
														}
														disabled={isDel}
														title={t("deleteFolderTitle")}
														className="p-1.5 mr-1 rounded text-text-muted hover:text-red-11 hover:bg-red-10/10 transition-colors shrink-0 disabled:opacity-50"
													>
														{isDel ? (
															<RefreshCw size={12} className="animate-spin" />
														) : (
															<Trash2 size={12} />
														)}
													</button>
												)}
											</div>
										);
									}

									const key = selectedFileLookupKey(
										src.provider,
										src.id,
										item.id,
									);
									const isSelected = !!selectedFiles[key];
									const hasTranscript = !!fileTranscripts[item.id];
									const isMedia = isMediaFile(item.name, item.contentType);
									const isDel = deleting.has(item.id);
									const itemPreview = sourceItemPreview(item, src.provider, src.id);
									const folderPreviews = () =>
										displayFiles
											.filter((it) => it.type === "file")
											.map((it) => sourceItemPreview(it, src.provider, src.id));
									// Find similar from the row asks about the whole file; from the
									// file's own search box, about where its preview last was.
									const similarTarget = {
										provider: src.provider,
										fileId: item.id,
										sourceId: src.id,
										name: item.name,
									};
									const similarRow = {
										list: "browse",
										from: "row",
										provider: src.provider,
										fileId: item.id,
									} as const;
									const similarBox = { ...similarRow, from: "searchBox" } as const;
									const similarOffered = canFindSimilar(itemPreview);

									return (
										<React.Fragment key={item.id}>
											<SourceFileItem
												viewMode={viewMode}
												item={item}
												provider={src.provider}
												sourceId={src.id}
												isSelected={isSelected}
												hasTranscript={hasTranscript}
												onToggle={() => toggleFile(src.id, src.provider, item)}
												onShare={() =>
													setShareTarget(
														shareRefFor(src.provider, src.id, item),
													)
												}
												onEdit={editSourceFile(
													sourceItemPreview(item, src.provider, src.id),
													currentFolderId || undefined,
												)}
												onPreview={
													canPreviewSourceFile(
														sourceItemPreview(item, src.provider, src.id),
													)
														? () =>
																setPreview(
																	openSourcePreview(
																		sourceItemPreview(item, src.provider, src.id),
																		displayFiles
																			.filter((it) => it.type === "file")
																			.map((it) =>
																				sourceItemPreview(
																					it,
																					src.provider,
																					src.id,
																				),
																			),
																	),
																)
														: undefined
												}
												onExportData={
													src.provider === "Local"
														? () => setExportTarget({ fileId: item.id, name: item.name })
														: isMedia
															? () =>
																setCloudExportTarget({
																	provider: src.provider,
																	sourceId: src.id,
																	fileId: item.id,
																	name: item.name,
																	size: item.size,
																	type: item.contentType,
																	url: item.url,
																})
															: undefined
												}
												onDelete={
													src.provider === "Share"
														? undefined
														: () => handleDelete(src.provider, src.id, item)
												}
												move={
													src.provider === "Local" || src.provider === "Share"
														? undefined
														: moveControl({
																provider: src.provider,
																sourceId: src.id,
																sourceName: src.accountName,
																fileId: item.id,
																fileName: item.name,
																currentFolderId: currentFolderId || undefined,
															})
												}
												deleting={isDel}
												visionStatus={
													visionByKey.get(`${src.provider}::${item.id}`) ?? null
												}
												onFindSimilar={
													similarOffered
														? () => toggleSimilar({ ...similarTarget, ...similarRow })
														: undefined
												}
												findSimilarOpen={isSimilarOpen(similarRow)}
											/>
											{isSimilarOpen(similarRow) ? similarPanel(underRowClass) : null}

											{/* Transcriber for a selected media file. In a grid it
                              spans the row rather than squeezing into a tile. */}
											{isSelected && isMedia && (
												<div
													className={
														viewMode === "list"
															? "ml-7 mb-1"
															: "col-span-full ml-1 mb-1"
													}
												>
													<SourceFileTranscriberInline
														url={item.url}
														fileId={item.id}
														name={item.name}
														contentType={item.contentType}
														provider={src.provider}
														sourceId={src.id}
														onTranscriptReady={handleTranscriptReady}
														isTranscribed={hasTranscript}
														visionStatus={visionByKey.get(`${src.provider}::${item.id}`) ?? null}
														onVisionAsked={refreshVisionStatuses}
														onViewTranscript={
															canPreviewSourceFile(
																sourceItemPreview(item, src.provider, src.id),
															)
																? (transcript) =>
																		setPreview({
																			...openSourcePreview(
																				sourceItemPreview(
																					item,
																					src.provider,
																					src.id,
																				),
																				displayFiles
																					.filter((it) => it.type === "file")
																					.map((it) =>
																						sourceItemPreview(
																							it,
																							src.provider,
																							src.id,
																						),
																					),
																			),
																			transcript: transcript
																				? {
																						text: transcript.text,
																						words: transcript.words,
																					}
																				: null,
																		})
																: undefined
														}
														onSeek={(sec) =>
															previewAt(itemPreview, folderPreviews(), sec)
														}
														onFindSimilar={
															similarOffered
																? () =>
																		toggleSimilar({
																			...similarTarget,
																			...similarBox,
																			tSec: playheads.current.get(
																				`${src.provider}::${item.id}`,
																			),
																		})
																: undefined
														}
														findSimilarOpen={isSimilarOpen(similarBox)}
													/>
												</div>
											)}
											{isSimilarOpen(similarBox) ? similarPanel(underRowClass) : null}
										</React.Fragment>
									);
								})}
							</div>
						)}

						{/* This computer: add files or a folder. */}
						{src.provider === "Local" && (
							<div className="mt-2 pt-2 border-t border-border space-y-1.5">
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										disabled={uploading}
										data-tour="add-source-files"
										onClick={() => void addFromThisComputer(src.id)}
										className="flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
									>
										{uploading ? (
											<>
												<RefreshCw size={12} className="animate-spin" /> {t("adding")}
											</>
										) : (
											<>
												<Plus size={12} /> {t("addFiles")}
											</>
										)}
									</button>
									{canPickLocalDirectory() && (
										<button
											type="button"
											disabled={uploading}
											onClick={() => void addFolderFromThisComputer(src.id)}
											className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
											title={t("addFolderTitle")}
										>
											<FolderOpen size={12} /> {t("folder")}
										</button>
									)}
									<button
										type="button"
										disabled={importing}
										onClick={() => importInputRef.current?.click()}
										className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
										title={t("importDataTitle")}
									>
										{importing ? <RefreshCw size={12} className="animate-spin" /> : <FileUp size={12} />} {t("importData")}
									</button>
									<input
										ref={importInputRef}
										type="file"
										multiple
										accept=".zip,application/zip"
										className="hidden"
										onChange={(e) => void importDataZips(e.target.files, src.id)}
									/>
								</div>
								{importNote && <p className="text-10px text-primary px-1">{importNote}</p>}
								<p className="text-10px text-text-muted px-1">
									{t("transcriptionYourChoice")}
								</p>
								{mutationError && (
									<p className="text-10px text-red-11 px-1">{mutationError}</p>
								)}
							</div>
						)}

						{/* Upload + New Folder controls (not for this computer) */}
						{src.provider !== "Local" && (
							<div className="mt-2 pt-2 border-t border-border space-y-1.5">
								{creatingFolderFor === src.id ? (
									<div className="flex items-center gap-1">
										<input
											autoFocus
											value={newFolderName}
											onChange={(e) => setNewFolderName(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter") {
													handleCreateFolder(src.provider, src.id);
												} else if (e.key === "Escape") {
													setCreatingFolderFor(null);
													setNewFolderName("");
												}
											}}
											placeholder={t("folderName")}
											className="flex-1 min-w-0 bg-background-tertiary border border-border rounded-md px-2 py-1 text-11px text-text-primary placeholder:text-text-muted outline-none focus:border-primary"
										/>
										<button
											type="button"
											disabled={savingFolder || !newFolderName.trim()}
											onClick={() => handleCreateFolder(src.provider, src.id)}
											className="p-1.5 rounded-md text-primary hover:bg-primary/10 transition-colors disabled:opacity-50"
											title={t("createFolder")}
										>
											{savingFolder ? (
												<RefreshCw size={12} className="animate-spin" />
											) : (
												<Check size={12} />
											)}
										</button>
										<button
											type="button"
											onClick={() => {
												setCreatingFolderFor(null);
												setNewFolderName("");
											}}
											className="p-1.5 rounded-md text-text-muted hover:bg-background-tertiary hover:text-text-primary transition-colors"
											title={t("cancel")}
										>
											<X size={12} />
										</button>
									</div>
								) : (
									<div className="flex items-center gap-1.5">
										<button
											type="button"
											disabled={uploading}
											onClick={() => {
												uploadTargetRef.current = {
													provider: src.provider,
													sourceId: src.id,
												};
												uploadInputRef.current?.click();
											}}
											className="flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
										>
											{uploading ? (
												<>
													<RefreshCw size={12} className="animate-spin" />{" "}
													{uploadStatus || t("uploading")}
												</>
											) : (
												<>
													<Upload size={12} /> {t("upload")}
												</>
											)}
										</button>
										<button
											type="button"
											disabled={uploading}
											onClick={() => {
												setCreatingFolderFor(src.id);
												setNewFolderName("");
												setMutationError(null);
											}}
											className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
											title={t("newFolder")}
										>
											<FolderPlus size={12} /> {t("folder")}
										</button>
									</div>
								)}
								{mutationError && (
									<p className="text-10px text-red-11 px-1">
										{mutationError}
									</p>
								)}
							</div>
						)}
					</div>
				)}
			</div>
		);
	};

	return (
		<div className="flex flex-col h-full">
			{needsWorker && !isGuest ? (
				<p className="text-10px text-text-muted px-2 pt-2">
					{t("visualGroupingNeedsWorker")}
				</p>
			) : null}
			{/* Hidden input shared by all source upload buttons */}
			<input
				ref={uploadInputRef}
				type="file"
				multiple
				accept={SOURCE_FILE_ACCEPT}
				className="hidden"
				onChange={(e) => handleUploadFiles(e.target.files)}
			/>

			{/* Search every source at once, and how file items are laid out */}
			<SourceSearchBar
				query={searchQuery}
				onQueryChange={setSearchQuery}
				viewMode={viewMode}
				onViewModeChange={setViewMode}
				searching={search.loading}
			/>

			{/* Selected count badge */}
			{totalSelected > 0 && (
				<div className="px-3 py-2 bg-primary/10 border-b border-border flex items-center gap-2 flex-wrap">
					<Check size={12} className="text-primary" />
					<span className="text-11px text-primary font-medium">
						{t("filesSelected", { count: totalSelected })}
					</span>
					<button
						type="button"
						onClick={clearAllSelected}
						title={t("deselectAllTitle")}
						className="ml-auto text-10px text-primary hover:underline shrink-0"
					>
						{t("deselectAll")}
					</button>
				</div>
			)}
			{/* Search results replace the accordion while a query is active */}
			{search.active && (
				<div className="flex-1 overflow-y-auto scrollbar-thin p-2">
					{search.error && (
						<p className="px-1 pb-1.5 text-10px text-amber-11">
							{search.error}
						</p>
					)}
					{!search.error && search.partial && (
						<p className="px-1 pb-1.5 text-10px text-amber-11">
							{t("searchPartial")}
						</p>
					)}
					{!search.error && search.possible && (
						<p className="px-1 pb-1.5 text-10px text-amber-11">
							{t("searchPossible")}
						</p>
					)}
					{!search.error && search.myFiles && (
						<p className="px-1 pb-1.5 text-10px text-text-muted">
							{search.myFiles.complete
								? t("myFilesAsListed", { ago: agoLabel(search.myFiles.asOf) })
								: t("myFilesIncomplete")}{" "}
							<button
								type="button"
								className="underline hover:text-primary disabled:opacity-50"
								onClick={search.refresh}
								disabled={search.loading}
							>
								{t("refresh")}
							</button>
						</p>
					)}
					<FileMatchFilter value={fileMatch} onChange={setFileMatch} counts={search.coverageCounts} />
					{searchHits.length === 0 ? (
						<p className="text-10px text-text-muted px-2 py-4 text-center">
							{search.loading
								? t("searchingFiles")
								: t("nothingMatched")}
						</p>
					) : (
						<div className={fileListClass(viewMode)}>
							{searchHits.map((hit) => {
								const key = selectedFileLookupKey(
									hit.provider,
									hit.sourceId,
									hit.item.id,
								);
								const isSelected = !!selectedFiles[key];
								const previewable = canPreviewSourceFile({
									name: hit.item.name,
									url: hit.item.url,
									contentType: hit.item.contentType,
									fileId: hit.item.id,
									provider: hit.provider,
								});
								const hitPreview = sourceItemPreview(
									hit.item,
									hit.provider,
									hit.sourceId,
								);
								const hitPreviews = () =>
									searchHits.map((h) =>
										sourceItemPreview(h.item, h.provider, h.sourceId),
									);
								const moments = hitMoments(search.moments, hit);
								const momentsOpen =
									moments.length > 0 && openMoments.has(hit.key);
								const similarRow = {
									list: "search",
									from: "row",
									provider: hit.provider,
									fileId: hit.item.id,
								} as const;
								return (
									<React.Fragment key={hit.key}>
										<SourceFileItem
											viewMode={viewMode}
											item={hit.item}
											provider={hit.provider}
											sourceId={hit.sourceId}
											isSelected={isSelected}
											hasTranscript={!!fileTranscripts[hit.item.id]}
											sourceLabel={accountLabel(hit.provider, hit.accountName)}
											snippet={hit.snippet}
											visionStatus={
												visionByKey.get(`${hit.provider}::${hit.item.id}`) ?? null
											}
											onToggle={() =>
												toggleFile(hit.sourceId, hit.provider, hit.item)
											}
											onEdit={editSourceFile(
												sourceItemPreview(hit.item, hit.provider, hit.sourceId),
											)}
											onPreview={
												previewable
													? () =>
															setPreview(
																openSourcePreview(
																	sourceItemPreview(
																		hit.item,
																		hit.provider,
																		hit.sourceId,
																	),
																	searchHits.map((h) =>
																		sourceItemPreview(
																			h.item,
																			h.provider,
																			h.sourceId,
																		),
																	),
																),
															)
													: undefined
											}
											onShare={() =>
												setShareTarget(
													shareRefFor(hit.provider, hit.sourceId, hit.item),
												)
											}
											// A file found only by a moment can be one the caller reaches
											// through a pipeline or a share rather than one of their own
											// folders; it moves from where it is browsed.
											move={
												hit.matchedOn === "moment"
													? undefined
													: moveControl({
															provider: hit.provider,
															sourceId: hit.sourceId,
															sourceName: hit.accountName,
															fileId: hit.item.id,
															fileName: hit.item.name,
														})
											}
											badge={
												moments.length > 0 || typeof hit.coverage === "number" ? (
													<>
														<FileCoverageBadge share={hit.coverage} />
														{moments.length > 0 ? (
															<MomentCountBadge
																count={moments.length}
																open={momentsOpen}
																onToggle={() => toggleMoments(hit.key)}
																controls={momentListId(hit.key)}
															/>
														) : null}
													</>
												) : undefined
											}
											onFindSimilar={
												canFindSimilar(hitPreview)
													? () =>
															toggleSimilar({
																...similarRow,
																sourceId: hit.sourceId,
																name: hit.item.name,
															})
													: undefined
											}
											findSimilarOpen={isSimilarOpen(similarRow)}
										/>
										{momentsOpen ? (
											<MomentList
												id={momentListId(hit.key)}
												moments={moments}
												max={ROW_MOMENT_LIMIT}
												label={t("momentsIn", { name: hit.item.name })}
												onJump={(m) => previewAt(hitPreview, hitPreviews(), m.t0)}
												canJump={() => previewable}
												className={underRowClass}
											/>
										) : null}
										{isSimilarOpen(similarRow) ? similarPanel(underRowClass) : null}
									</React.Fragment>
								);
							})}
						</div>
					)}
				</div>
			)}

			{/* Files other people shared. Flat and cross-provider, because a received
          share can come from a source this user has no connection to. */}
			{!restrictToSelection &&
				!search.active &&
				sharedWithMe.hits.length > 0 && (
					<div className="border-b border-border">
						<button
							type="button"
							onClick={() => setShowSharedWithMe((v) => !v)}
							className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary transition-colors"
						>
							{showSharedWithMe ? (
								<ChevronDown size={12} className="text-text-muted shrink-0" />
							) : (
								<ChevronRight size={12} className="text-text-muted shrink-0" />
							)}
							<Users size={12} className="text-primary shrink-0" />
							<span className="text-11px text-text-primary font-medium flex-1 min-w-0 truncate">
								{t("sharedWithMe")}
							</span>
							<span className="text-10px text-text-muted shrink-0">
								{sharedWithMe.hits.length}
							</span>
						</button>
						{showSharedWithMe && (
							<div className={`px-2 pb-2 ${fileListClass(viewMode)}`}>
								{sharedWithMe.hits.map((hit) => {
									const key = selectedFileLookupKey(
										hit.provider,
										hit.sourceId,
										hit.item.id,
									);
									const isSelected = !!selectedFiles[key];
									const similarRow = {
										list: "shared",
										from: "row",
										provider: hit.provider,
										fileId: hit.item.id,
									} as const;
									return (
										<React.Fragment key={hit.key}>
											<SourceFileItem
												viewMode={viewMode}
												item={hit.item}
												provider={hit.provider}
												sourceId={hit.sourceId}
												isSelected={isSelected}
												hasTranscript={!!fileTranscripts[hit.item.id]}
												sourceLabel={accountLabel(hit.provider, hit.accountName)}
												onToggle={() =>
													toggleFile(hit.sourceId, hit.provider, hit.item)
												}
												onEdit={editSourceFile(
													sourceItemPreview(hit.item, hit.provider, hit.sourceId),
												)}
												onPreview={() =>
													setPreview(
														openSourcePreview(
															sourceItemPreview(
																hit.item,
																hit.provider,
																hit.sourceId,
															),
															sharedWithMe.hits.map((h) =>
																sourceItemPreview(h.item, h.provider, h.sourceId),
															),
														),
													)
												}
												onFindSimilar={
													canFindSimilar(
														sourceItemPreview(hit.item, hit.provider, hit.sourceId),
													)
														? () =>
																toggleSimilar({
																	...similarRow,
																	sourceId: hit.sourceId,
																	name: hit.item.name,
																})
														: undefined
												}
												findSimilarOpen={isSimilarOpen(similarRow)}
											/>
											{isSimilarOpen(similarRow) ? similarPanel(underRowClass) : null}
										</React.Fragment>
									);
								})}
							</div>
						)}
					</div>
				)}

			{/* Source accordion */}
			<div
				className={`flex-1 overflow-y-auto scrollbar-thin ${search.active ? "hidden" : ""}`}
			>
				{fileSources.length === 0 && (
					<div className="p-4 text-center">
						<p className="text-text-muted text-1">
							{t("noSources")}
						</p>
					</div>
				)}

				{(restrictToSelection ? sharedFileGroups : fileSources).map((src) =>
					renderSourceRow(src),
				)}

				{/* Opened from a WordPress site: its Media Library, beside This computer. */}
				{!restrictToSelection ? <ExternalHostMediaSource /> : null}

				{isGuest && !inArtifact && !restrictToSelection && (
					<div data-guest-share-links className="px-3 py-2.5 border-b border-border">
						<ShareLinkAdd guest />
					</div>
				)}

				{isGuest && !inArtifact && !restrictToSelection && (
					<p data-guest-sources-note className="text-10px text-text-muted px-3 py-2.5 border-b border-border">
						{t("guestSourcesNote")}{" "}
						<a href={guestSignInHref()} className="text-primary hover:underline">
							{t("signUpFree")}
						</a>
					</p>
				)}

				{!inArtifact && <RssFeedsSection
					pipelineId={pipelineId}
					selectedFiles={effectiveFiles}
					onToggleFile={(file) =>
						toggleFile(file.sourceId, file.provider, {
							id: file.fileId,
							type: "file",
							name: file.name,
							url: file.url,
							contentType: file.contentType,
						})
					}
					onPreviewMedia={(url, name, contentType) => {
						const file = {
							name,
							url,
							contentType,
							fileId: url,
							provider: "Rss",
						};
						setPreview(openSourcePreview(file, [file]));
					}}
					restrictToSelection={restrictToSelection}
				/>}

				{!inArtifact && <WebsiteSourcesSection
					pipelineId={pipelineId}
					selectedFiles={effectiveFiles}
					onToggleFile={(file) =>
						toggleFile(file.sourceId, file.provider, {
							id: file.fileId,
							type: "file",
							name: file.name,
							url: file.url,
							contentType: file.contentType,
						})
					}
					onPreviewMedia={(url, name, contentType) => {
						const file = {
							name,
							url,
							contentType,
							fileId: url,
							provider: "Website",
						};
						setPreview(openSourcePreview(file, [file]));
					}}
					restrictToSelection={restrictToSelection}
				/>}

				{!restrictToSelection && (
					<AddSourceSection
						userId={connectUserId}
						onGhlActivated={refreshGhl}
					/>
				)}
			</div>

			<SourceFilePreviewDialog
				file={preview?.file ?? null}
				siblings={preview?.siblings}
				seedTranscript={preview?.transcript}
				pipelineId={pipelineId}
				startSec={preview?.startSec}
				onTimeChange={(file, sec) => {
					if (file.provider && file.fileId) {
						playheads.current.set(`${file.provider}::${file.fileId}`, sec);
					}
				}}
				onSelect={(file) =>
					setPreview((p) => (p ? { ...p, file, startSec: undefined } : null))
				}
				onOpenAt={(file, sec) =>
					setPreview((p) => ({ ...openSourcePreview(file, p?.siblings ?? []), startSec: sec }))
				}
				onClose={() => setPreview(null)}
			/>

			{exportTarget && (
				<LocalSourceExportDialog
					fileId={exportTarget.fileId}
					fileName={exportTarget.name}
					onClose={() => setExportTarget(null)}
				/>
			)}

			{cloudExportTarget && (
				<CloudSourceExportDialog file={cloudExportTarget} onClose={() => setCloudExportTarget(null)} />
			)}

			{shareTarget && (
				<EntityShareDialog
					open
					onOpenChange={(open) => {
						if (open) return;
						setShareTarget(null);
						// A grant just added or removed changes what the other side sees, and
						// the owner's own list of shared files if they removed their last one.
						sharedWithMe.reload();
					}}
					kind="file"
					entityId={shareTarget.fileId}
					entityName={shareTarget.name}
					isOwner
					fileRef={shareTarget}
				/>
			)}
		</div>
	);
};

export default PipelineSourcesTab;
