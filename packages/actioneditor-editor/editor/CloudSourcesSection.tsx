import {
	AlertCircle,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Cloud,
	Eye,
	FileText,
	Film,
	FolderOpen,
	FolderPlus,
	HardDrive,
	Image as ImageIcon,
	Loader2,
	Music,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
	Upload,
	Users,
	X,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { askConfirm } from "@/lib/editor/web-confirm";
import { shownFileName } from "./library-file-kind";
import { PptxToVideoButton } from "./PptxToVideoButton";
import { fetchAllBrowsePages } from "@/lib/util/browse-all-pages";
import { useMyFilesHomeLabel } from "@/lib/storage/my-files-home-label";
import type { MomentHit } from "@/lib/media/search/types";
import { foldersBeforeFiles } from "@/lib/bulk-generate/source-parts";
import {
	createFolderInSource,
	deleteFromSource,
	type CloudSourceProvider,
	SHARED_STORAGE_SOURCE_ID,
	type SourceProvider,
	uploadToSource,
} from "../services/pipeline-source-upload";
import { toast } from "../stores/notification-store";
import { MomentList } from "./MomentList";
import { MoveSourceFileButton } from "./MoveSourceFileButton";
import {
	canEditSourceInDocument,
	canPreviewSourceFile,
	openSourceInDocumentEditor,
	openSourcePreview,
	SourceFilePreviewDialog,
	type SourcePreviewFile,
	type SourcePreviewSession,
} from "./SourceFilePreviewDialog";
import { MOSTLY_SHARE } from "@/lib/media/search/coverage";
import { FileCoverageBadge, MomentCountBadge, ROW_MOMENT_LIMIT } from "./SourceSearch";

/**
 * Cloud Sources section for the Inspector's project assets.
 *
 * Lets the user browse and import media from every connected cloud source:
 *   - GoHighLevel locations they own
 *   - "My Files" (their folder in the shared GHL location)
 *   - GHL locations shared with them ("Shared with me")
 *
 * When a search query is active it instead renders federated results from the
 * /api/media/search aggregator (across every source above), so a single search
 * box surfaces files from anywhere the user can reach.
 *
 * Endpoints come from window.__mediaEditorCloudSources (injected by the host).
 */

type MediaType = "video" | "image" | "audio";

interface CloudSources {
	ghlLocationsUrl?: string | null;
	ghlBrowseUrl?: string | null;
	ghlBrowseSharedUrl?: string | null;
	mediaSearchUrl?: string | null;
	userId?: string | null;
	ghlActivation?: { needed: boolean; installUrl: string | null } | null;
}

interface GhlLocation {
	location_id: string;
	location_name: string;
	owned: boolean;
}

/** A selectable cloud source in the account list. */
interface Source {
	kind: "ghl" | "shared";
	/** GHL location_id | "shared". */
	id: string;
	name: string;
	owned: boolean;
}

interface BrowseItem {
	id: string;
	type: "file" | "folder";
	name: string;
	mediaType: MediaType | null;
	size?: number;
	url?: string | null;
}

interface SearchResult {
	id: string;
	source: "ghl" | "shared";
	accountId: string;
	accountName: string;
	owned: boolean;
	fileId: string;
	name: string;
	mediaType: MediaType;
	size?: number;
	url?: string | null;
	/** Sources-accordion provider (HighLevel, SharedStorage). */
	provider?: string;
	/** 0..1 of the file that captions, on-screen text or tags matched, when measured. */
	coverage?: number;
}

const VIDEO_EXT = [
	"mp4",
	"mov",
	"avi",
	"mkv",
	"webm",
	"m4v",
	"wmv",
	"mpg",
	"mpeg",
];
const AUDIO_EXT = ["mp3", "wav", "aac", "m4a", "ogg", "flac", "wma", "opus"];
const IMAGE_EXT = [
	"jpg",
	"jpeg",
	"png",
	"gif",
	"webp",
	"svg",
	"bmp",
	"tiff",
	"heic",
	"avif",
];

function getCloudSources(): CloudSources | null {
	const w = window as unknown as Record<string, unknown>;
	return (w.__mediaEditorCloudSources as CloudSources | undefined) ?? null;
}

/** Map a browse source kind to the upload/create-folder provider. */
function providerForKind(kind: Source["kind"]): CloudSourceProvider {
	if (kind === "shared") return "SharedStorage";
	return "HighLevel";
}

function browseItemPreview(
	item: BrowseItem,
	provider: string,
	sourceId?: string,
): SourcePreviewFile {
	return {
		name: item.name,
		url: item.url ?? undefined,
		fileId: item.id,
		provider,
		sourceId,
	};
}

function searchResultPreview(r: SearchResult): SourcePreviewFile {
	return {
		name: r.name,
		url: r.url ?? undefined,
		fileId: r.fileId,
		// The route names the provider.
		provider:
			r.provider ?? (r.source === "shared" ? "SharedStorage" : "HighLevel"),
		sourceId: r.accountId,
	};
}

/** A DOM id for the moment list under one cloud result. */
function cloudMomentListId(resultId: string): string {
	return `cloud-moments-${resultId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** The source id the upload/folder service expects for a given source. */
function writeSourceId(src: Source): string {
	if (src.kind === "shared") return SHARED_STORAGE_SOURCE_ID;
	return src.id;
}

function mediaTypeFromName(
	name: string,
	contentType?: string,
): MediaType | null {
	const ct = (contentType || "").toLowerCase();
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("image/")) return "image";
	if (ct.startsWith("audio/")) return "audio";
	const ext = (name.split(".").pop() || "").toLowerCase();
	if (VIDEO_EXT.includes(ext)) return "video";
	if (AUDIO_EXT.includes(ext)) return "audio";
	if (IMAGE_EXT.includes(ext)) return "image";
	return null;
}

function mediaIcon(type: MediaType | null) {
	switch (type) {
		case "video":
			return Film;
		case "audio":
			return Music;
		case "image":
			return ImageIcon;
		default:
			return FileText;
	}
}

function formatSize(bytes?: number): string {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024)
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

interface CloudSourcesSectionProps {
	/** Current value of the Media search box. When non-empty, show federated results. */
	searchQuery: string;
	/** Import a resolved media URL into the editor's local media library. */
	onImportUrl: (
		url: string,
		name: string,
		mimeType?: string,
	) => Promise<void> | void;
}

export const CloudSourcesSection: React.FC<CloudSourcesSectionProps> = ({
	searchQuery,
	onImportUrl,
}) => {
	const t = useTranslations("pipelineSources.cloudSourcesSection");
	const sources = useMemo(getCloudSources, []);
	const hasAnySource = !!(
		sources?.ghlLocationsUrl ||
		sources?.ghlBrowseSharedUrl
	);

	const [isOpen, setIsOpen] = useState(false);
	const [accountsLoading, setAccountsLoading] = useState(false);
	const [ghlLocs, setGhlLocs] = useState<GhlLocation[]>([]);
	const [accountsLoaded, setAccountsLoaded] = useState(false);

	// Browse state for the currently-open source.
	const [activeSource, setActiveSource] = useState<Source | null>(null);
	const [folderStack, setFolderStack] = useState<
		Array<{ id: string; name: string }>
	>([]);
	const [browseItems, setBrowseItems] = useState<BrowseItem[]>([]);
	const [browseLoading, setBrowseLoading] = useState(false);
	const [browseError, setBrowseError] = useState<string | null>(null);

	// Import progress (keyed by item/result id).
	const [importing, setImporting] = useState<Set<string>>(new Set());

	// Upload / folder-creation state for the currently-open source.
	const [uploading, setUploading] = useState(false);
	const [creatingFolder, setCreatingFolder] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const [savingFolder, setSavingFolder] = useState(false);
	const [mutationError, setMutationError] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<Set<string>>(new Set());
	const [preview, setPreview] = useState<SourcePreviewSession | null>(null);

	// Folder currently in view within the open source ("" = source root).
	const currentFolderId =
		folderStack.length > 0 ? folderStack[folderStack.length - 1].id : "";

	// Federated search state.
	const trimmedQuery = searchQuery.trim();
	const isSearching = trimmedQuery.length > 0;
	const [results, setResults] = useState<SearchResult[]>([]);
	// Where inside the results the query matched (captions, on-screen text,
	// objects, tags, words), and which results have their moments open.
	const [moments, setMoments] = useState<MomentHit[]>([]);
	const [openMoments, setOpenMoments] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [searchLoading, setSearchLoading] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);

	// ── Load accounts ─────────────────────────────────────────────────────────
	const loadAccounts = useCallback(async () => {
		if (!sources) return;
		setAccountsLoading(true);
		try {
			const ghlRes = sources.ghlLocationsUrl
				? await fetch(sources.ghlLocationsUrl, { credentials: "include" })
						.then((r) => (r.ok ? r.json() : { locations: [] }))
						.catch(() => ({ locations: [] }))
				: { locations: [] };
			setGhlLocs((ghlRes.locations ?? []) as GhlLocation[]);
			setAccountsLoaded(true);
		} finally {
			setAccountsLoading(false);
		}
	}, [sources]);

	// Lazy-load accounts the first time the section is opened (or a search runs).
	useEffect(() => {
		if ((isOpen || isSearching) && !accountsLoaded && !accountsLoading) {
			void loadAccounts();
		}
	}, [isOpen, isSearching, accountsLoaded, accountsLoading, loadAccounts]);

	// ── Build grouped source lists ──────────────────────────────────────────────
	// My Files names the folder it shows when the person chose one of their own.
	const myFilesHome = useMyFilesHomeLabel(Boolean(sources?.ghlBrowseSharedUrl));
	const myAccounts: Source[] = useMemo(() => {
		const list: Source[] = [];
		for (const l of ghlLocs.filter((x) => x.owned)) {
			list.push({
				kind: "ghl",
				id: l.location_id,
				name: l.location_name,
				owned: true,
			});
		}
		// Included Storage (this install's Supabase) is no longer offered.
		if (sources?.ghlBrowseSharedUrl) {
			list.push({
				kind: "shared",
				id: "shared",
				name: myFilesHome ? `${t("myFiles")} · ${myFilesHome}` : t("myFiles"),
				owned: true,
			});
		}
		return list;
	}, [ghlLocs, sources?.ghlBrowseSharedUrl, myFilesHome, t]);

	const sharedAccounts: Source[] = useMemo(
		() =>
			ghlLocs
				.filter((x) => !x.owned)
				.map((l) => ({
					kind: "ghl" as const,
					id: l.location_id,
					name: l.location_name,
					owned: false,
				})),
		[ghlLocs],
	);

	// ── Browse a folder of the active source ────────────────────────────────────
	const browse = useCallback(
		// `fresh` asks the provider now. A folder is otherwise answered from the
		// server's own index of it for a few minutes (integrations/highlevel/folder-index.ts).
		async (src: Source, folderId: string, fresh = false) => {
			if (!sources) return;
			setBrowseLoading(true);
			setBrowseError(null);
			try {
				const { items: raw } = await fetchAllBrowsePages((offset, limit) => {
					const qs = new URLSearchParams({
						limit: String(limit),
						offset: String(offset),
					});
					// Only the first page asks again; the rest read what it saved.
					if (fresh && offset === 0) qs.set("refresh", "1");
					if (src.kind === "ghl") {
						if (!sources.ghlBrowseUrl)
							throw new Error(t("errors.ghlBrowseUnavailable"));
						qs.set("location_id", src.id);
						if (folderId) qs.set("parent_id", folderId);
						return `${sources.ghlBrowseUrl}?${qs}`;
					}
					if (!sources.ghlBrowseSharedUrl)
						throw new Error(t("errors.sharedUnavailable"));
					if (folderId) qs.set("parent_id", folderId);
					return `${sources.ghlBrowseSharedUrl}?${qs}`;
				});
				const mapped: BrowseItem[] = raw.map((it) => {
					const type = (it.type as string) === "folder" ? "folder" : "file";
					const name = String(it.name || "Untitled");
					const contentType = String(it.contentType || "");
					return {
						id: String(it.id),
						type,
						name,
						size: typeof it.size === "number" ? it.size : undefined,
						mediaType:
							type === "folder" ? null : mediaTypeFromName(name, contentType),
						url: it.url ? String(it.url) : null,
					};
				});
				// Keep folders + supported media files only.
				setBrowseItems(
					foldersBeforeFiles(
						mapped.filter(
							(m) =>
								m.type === "folder" || m.mediaType !== null,
						),
					),
				);
			} catch (err) {
				setBrowseError(err instanceof Error ? err.message : t("errors.browse"));
				setBrowseItems([]);
			} finally {
				setBrowseLoading(false);
			}
		},
		[sources, t],
	);

	const openSource = useCallback(
		(src: Source) => {
			// A source's root is browsed with NO parent_id so the server falls back
			// to the user's root folder. Sending parent_id=0 makes GHL list a
			// non-existent folder, hiding folders the user created under My Files.
			setActiveSource(src);
			setFolderStack([{ id: "", name: src.name }]);
			setCreatingFolder(false);
			setNewFolderName("");
			setMutationError(null);
			void browse(src, "");
		},
		[browse],
	);

	const closeSource = useCallback(() => {
		setActiveSource(null);
		setBrowseItems([]);
		setBrowseError(null);
		setFolderStack([]);
		setCreatingFolder(false);
		setNewFolderName("");
		setMutationError(null);
	}, []);

	const enterFolder = useCallback(
		(folder: BrowseItem) => {
			if (!activeSource) return;
			setFolderStack((prev) => [...prev, { id: folder.id, name: folder.name }]);
			void browse(activeSource, folder.id);
		},
		[activeSource, browse],
	);

	const navigateCrumb = useCallback(
		(index: number) => {
			if (!activeSource) return;
			const target = folderStack[index];
			setFolderStack((prev) => prev.slice(0, index + 1));
			setCreatingFolder(false);
			setMutationError(null);
			void browse(activeSource, target.id);
		},
		[activeSource, folderStack, browse],
	);

	// ── Upload / create folder into the current folder ──────────────────────────
	const handleUploadFiles = useCallback(
		async (files: FileList | null) => {
			if (!activeSource || !files || files.length === 0) return;
			const count = files.length;
			setUploading(true);
			setMutationError(null);
			try {
				for (const file of Array.from(files)) {
					await uploadToSource({
						provider: providerForKind(activeSource.kind),
						sourceId: writeSourceId(activeSource),
						parentFolderId: currentFolderId,
						file,
					});
				}
				toast.success(t("uploaded"), t("filesAdded", { count }));
				await browse(activeSource, currentFolderId, true);
			} catch (err) {
				const msg = err instanceof Error ? err.message : t("uploadFailed");
				setMutationError(msg);
				toast.error(t("uploadFailed"), msg);
			} finally {
				setUploading(false);
			}
		},
		[activeSource, currentFolderId, browse, t],
	);

	const handleConfirmCreateFolder = useCallback(async () => {
		const name = newFolderName.trim();
		if (!activeSource || !name) return;
		setSavingFolder(true);
		setMutationError(null);
		try {
			await createFolderInSource({
				provider: providerForKind(activeSource.kind),
				sourceId: writeSourceId(activeSource),
				parentFolderId: currentFolderId,
				name,
			});
			setNewFolderName("");
			setCreatingFolder(false);
			await browse(activeSource, currentFolderId, true);
		} catch (err) {
			setMutationError(
				err instanceof Error ? err.message : t("errors.createFolder"),
			);
		} finally {
			setSavingFolder(false);
		}
	}, [activeSource, currentFolderId, newFolderName, browse, t]);

	const handleDeleteItem = useCallback(
		async (item: BrowseItem) => {
			if (!activeSource) return;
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
				await deleteFromSource({
					provider: providerForKind(activeSource.kind),
					sourceId: writeSourceId(activeSource),
					mediaId: item.id,
					isFolder: item.type === "folder",
				});
				toast.success(t("deleted"), t("deletedBody", { name: item.name }));
				await browse(activeSource, currentFolderId, true);
			} catch (err) {
				const msg =
					err instanceof Error
						? err.message
						: item.type === "folder"
							? t("errors.deleteFolder")
							: t("errors.deleteFile");
				setMutationError(msg);
				toast.error(t("deleteFailed"), msg);
			} finally {
				setDeleting((prev) => {
					const next = new Set(prev);
					next.delete(item.id);
					return next;
				});
			}
		},
		[activeSource, currentFolderId, browse, t],
	);

	// Delete the folder currently open in the browser (only valid inside a
	// subfolder). This covers the case where a user opens an empty folder to
	// confirm it's empty and wants to remove it without navigating back up.
	const handleDeleteCurrentFolder = useCallback(async () => {
		if (!activeSource || folderStack.length <= 1) return;
		const current = folderStack[folderStack.length - 1];
		const parent = folderStack[folderStack.length - 2];
		const confirmed = await askConfirm(t("confirmDeleteFolder", { name: current.name }), "delete");
		if (!confirmed) return;

		setDeleting((prev) => new Set(prev).add(current.id));
		setMutationError(null);
		try {
			await deleteFromSource({
				provider: providerForKind(activeSource.kind),
				sourceId: writeSourceId(activeSource),
				mediaId: current.id,
				isFolder: true,
			});
			toast.success(t("deleted"), t("deletedBody", { name: current.name }));
			setFolderStack((prev) => prev.slice(0, -1));
			await browse(activeSource, parent.id, true);
		} catch (err) {
			const msg =
				err instanceof Error ? err.message : t("errors.deleteFolder");
			setMutationError(msg);
			toast.error(t("deleteFailed"), msg);
		} finally {
			setDeleting((prev) => {
				const next = new Set(prev);
				next.delete(current.id);
				return next;
			});
		}
	}, [activeSource, folderStack, browse, t]);

	// ── Resolve a download URL + import ─────────────────────────────────────────
	const withImporting = useCallback(
		async (key: string, fn: () => Promise<void>) => {
			setImporting((prev) => new Set(prev).add(key));
			try {
				await fn();
			} catch (err) {
				toast.error(
					t("importFailed"),
					err instanceof Error ? err.message : t("errors.unknown"),
				);
			} finally {
				setImporting((prev) => {
					const next = new Set(prev);
					next.delete(key);
					return next;
				});
			}
		},
		[t],
	);

	const importBrowseItem = useCallback(
		(item: BrowseItem) => {
			if (!activeSource) return;
			void withImporting(item.id, async () => {
				const url = item.url ?? null;
				if (!url) throw new Error(t("errors.noDownloadableUrl"));
				await onImportUrl(url, item.name);
				toast.success(t("added"), t("addedBody", { name: item.name }));
			});
		},
		[activeSource, onImportUrl, withImporting, t],
	);

	const importSearchResult = useCallback(
		(r: SearchResult) => {
			void withImporting(r.id, async () => {
				const url = r.url ?? null;
				if (!url) throw new Error(t("errors.noDownloadableUrl"));
				await onImportUrl(url, r.name);
				toast.success(t("added"), t("addedBody", { name: r.name }));
			});
		},
		[onImportUrl, withImporting, t],
	);

	// ── Federated search ────────────────────────────────────────────────────────
	useEffect(() => {
		if (!isSearching || !sources?.mediaSearchUrl) {
			setResults([]);
			setMoments([]);
			setSearchError(null);
			return;
		}
		let cancelled = false;
		setSearchLoading(true);
		setSearchError(null);
		const timer = setTimeout(() => {
			fetch(`${sources.mediaSearchUrl}?q=${encodeURIComponent(trimmedQuery)}`, {
				credentials: "include",
			})
				.then(async (res) => {
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
					return res.json();
				})
				.then((data) => {
					if (cancelled) return;
					setResults((data.results ?? []) as SearchResult[]);
					setMoments(Array.isArray(data.moments) ? (data.moments as MomentHit[]) : []);
				})
				.catch((err) => {
					if (cancelled) return;
					setMoments([]);
					setSearchError(err instanceof Error ? err.message : t("errors.search"));
				})
				.finally(() => {
					if (!cancelled) setSearchLoading(false);
				});
		}, 300);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [isSearching, trimmedQuery, sources?.mediaSearchUrl, t]);

	const handleConnectGhl = useCallback(() => {
		if (sources?.userId) {
			window.open(
				"/api/ghl/auth/start",
				"_blank",
				"noopener,noreferrer",
			);
		}
	}, [sources?.userId]);

	if (!hasAnySource) return null;

	// ── Federated search results view ───────────────────────────────────────────
	if (isSearching) {
		return (
			<div
				data-tour="cloud-sources"
				className="mt-4 pt-3 border-t border-border"
			>
				<div className="flex items-center gap-1.5 mb-2">
					<Cloud size={12} className="text-primary" />
					<span className="text-10px font-medium text-text-secondary uppercase tracking-wider">
						{t("cloudResults")}
					</span>
					{searchLoading && (
						<Loader2 size={11} className="animate-spin text-text-muted" />
					)}
				</div>

				{searchError ? (
					<div className="flex items-center gap-2 py-3 px-2 text-10px text-red-11">
						<AlertCircle size={12} /> {searchError}
					</div>
				) : !searchLoading && results.length === 0 ? (
					<p className="text-10px text-text-muted py-2">
						{t("noMatches", { query: trimmedQuery })}
					</p>
				) : (
					<div className="flex flex-col">
						{results.map((r) => {
							const Icon = mediaIcon(r.mediaType);
							const isImp = importing.has(r.id);
							const previewFile = searchResultPreview(r);
							const previewable = canPreviewSourceFile(previewFile);
							const editable = canEditSourceInDocument(previewFile);
							const rowMoments = moments.filter(
								(m) =>
									m.fileId === r.fileId && m.provider === previewFile.provider,
							);
							const momentsOpen =
								rowMoments.length > 0 && openMoments.has(r.id);
							return (
								<React.Fragment key={r.id}>
									<div className="flex flex-wrap items-center rounded-lg hover:bg-background-elevated transition-colors group">
										<button
											onClick={() => importSearchResult(r)}
											disabled={isImp}
											className={`flex items-center gap-2.5 px-2 py-1.5 text-left min-w-0 disabled:opacity-60 ${
												rowMoments.length > 0 || (r.coverage ?? 0) >= MOSTLY_SHARE ? "basis-full" : "flex-1"
											}`}
										>
											<div className="w-8 h-8 rounded bg-background-tertiary flex items-center justify-center shrink-0">
												<Icon size={13} className="text-text-muted" />
											</div>
											<div className="flex-1 min-w-0">
												<p className="text-11px text-text-primary truncate font-medium" title={r.name}>
													{shownFileName(r.name)}
												</p>
												<p className="text-9px text-text-muted truncate">
													{[r.accountName, formatSize(r.size)]
														.filter(Boolean)
														.join(" · ")}
												</p>
											</div>
											<span className="p-1.5 rounded bg-primary/10 group-hover:bg-primary/20 transition-colors shrink-0">
												{isImp ? (
													<Loader2
														size={12}
														className="animate-spin text-primary"
													/>
												) : (
													<Plus size={12} className="text-primary" />
												)}
											</span>
										</button>
										<FileCoverageBadge share={r.coverage} className="ml-2 mr-1" />
										{rowMoments.length > 0 && (
											<MomentCountBadge
												count={rowMoments.length}
												open={momentsOpen}
												onToggle={() =>
													setOpenMoments((open) => {
														const next = new Set(open);
														if (next.has(r.id)) next.delete(r.id);
														else next.add(r.id);
														return next;
													})
												}
												controls={cloudMomentListId(r.id)}
												className="mr-1"
											/>
										)}
										{editable && (
											<button
												type="button"
												title={t("editInDocument")}
												onClick={() => openSourceInDocumentEditor(previewFile)}
												className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
											>
												<Pencil size={12} />
											</button>
										)}
										<PptxToVideoButton file={previewFile} />
										{previewable && (
											<button
												type="button"
												title={t("preview")}
												onClick={() =>
													setPreview(
														openSourcePreview(
															previewFile,
															results.map(searchResultPreview),
														),
													)
												}
												className="p-1.5 mr-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
											>
												<Eye size={12} />
											</button>
										)}
										{r.owned && (
											<MoveSourceFileButton
												provider={
													r.source === "shared"
														? "SharedStorage"
														: "HighLevel"
												}
												sourceId={
													r.source === "shared"
														? SHARED_STORAGE_SOURCE_ID
														: r.accountId
												}
												sourceName={r.accountName}
												fileId={r.fileId}
												fileName={r.name}
												onMoved={() => {
													if (activeSource)
														void browse(activeSource, currentFolderId, true);
												}}
											/>
										)}
									</div>
									{momentsOpen && (
										<MomentList
											id={cloudMomentListId(r.id)}
											moments={rowMoments}
											max={ROW_MOMENT_LIMIT}
											label={t("momentsIn", { name: r.name })}
											onJump={(m) =>
												setPreview({
													...openSourcePreview(
														previewFile,
														results.map(searchResultPreview),
													),
													startSec: m.t0,
												})
											}
											canJump={() => previewable}
											className="ml-10 mb-1"
										/>
									)}
								</React.Fragment>
							);
						})}
					</div>
				)}
				<SourceFilePreviewDialog
					file={preview?.file ?? null}
					siblings={preview?.siblings}
					startSec={preview?.startSec}
					onSelect={(file) =>
						setPreview((p) => (p ? { ...p, file, startSec: undefined } : null))
					}
					onClose={() => setPreview(null)}
				/>
			</div>
		);
	}

	// ── Browse / account list view ──────────────────────────────────────────────
	return (
		<div data-tour="cloud-sources" className="mt-4 pt-3 border-t border-border">
			<div className="flex items-center gap-1.5 w-full mb-2">
				<button
					type="button"
					onClick={() => {
						setIsOpen((v) => {
							if (v) closeSource();
							return !v;
						});
					}}
					className="flex items-center gap-1.5 flex-1 min-w-0 text-left group"
				>
					<ChevronDown
						size={12}
						className={`text-text-muted group-hover:text-text-primary transition-transform duration-200 ${
							isOpen ? "" : "-rotate-90"
						}`}
					/>
					<Cloud size={12} className="text-primary" />
					<span className="text-10px font-medium text-text-secondary group-hover:text-text-primary uppercase tracking-wider">
						{t("title")}
					</span>
				</button>
				<button
					type="button"
					onClick={() => {
						setAccountsLoaded(false);
						void loadAccounts();
						// The open folder is read from the provider again too.
						if (activeSource) void browse(activeSource, currentFolderId, true);
					}}
					className="ml-auto p-1 rounded hover:bg-background-tertiary text-text-muted hover:text-text-secondary transition-colors"
					title={t("refreshTitle")}
					aria-label={t("refreshTitle")}
				>
					<RefreshCw
						size={11}
						className={accountsLoading ? "animate-spin" : ""}
					/>
				</button>
			</div>

			{isOpen && (
				<div className="animate-in slide-in-from-top-2 duration-200">
					{sources?.ghlActivation?.needed &&
					sources.ghlActivation.installUrl ? (
						<div className="mb-2 rounded-lg border border-amber-8/40 bg-amber-9/10 px-2.5 py-2 text-11px text-amber-12">
							{t.rich("reconnectGhl", { strong: (chunks) => <strong>{chunks}</strong> })}{" "}
							<button
								type="button"
								className="underline text-amber-12 bg-transparent border-0 p-0 cursor-pointer"
								onClick={() => {
									const href = sources.ghlActivation?.installUrl;
									if (href) window.open(href, "_blank", "noopener,noreferrer");
								}}
							>
								{t("reauthorizeGhl")}
							</button>
						</div>
					) : null}
					{activeSource ? (
						<SourceBrowser
							source={activeSource}
							folderStack={folderStack}
							items={browseItems}
							loading={browseLoading}
							error={browseError}
							importing={importing}
							canWrite={activeSource.owned}
							uploading={uploading}
							creatingFolder={creatingFolder}
							newFolderName={newFolderName}
							savingFolder={savingFolder}
							mutationError={mutationError}
							deleting={deleting}
							onBack={closeSource}
							onCrumb={navigateCrumb}
							onEnterFolder={enterFolder}
							onImport={importBrowseItem}
							onPreview={(item) => {
								const provider = providerForKind(activeSource.kind);
								setPreview(
									openSourcePreview(
										browseItemPreview(item, provider, activeSource.id),
										browseItems
											.filter((it) => it.type === "file")
											.map((it) =>
												browseItemPreview(it, provider, activeSource.id),
											),
									),
								);
							}}
							onDeleteItem={handleDeleteItem}
							onMoved={() => {
								if (activeSource) void browse(activeSource, currentFolderId, true);
							}}
							onDeleteCurrentFolder={handleDeleteCurrentFolder}
							onUploadFiles={handleUploadFiles}
							onStartCreateFolder={() => {
								setMutationError(null);
								setCreatingFolder(true);
							}}
							onCancelCreateFolder={() => {
								setCreatingFolder(false);
								setNewFolderName("");
							}}
							onFolderNameChange={setNewFolderName}
							onConfirmCreateFolder={handleConfirmCreateFolder}
						/>
					) : (
						<AccountList
							loading={accountsLoading}
							myAccounts={myAccounts}
							sharedAccounts={sharedAccounts}
							canConnectGhl={!!sources?.userId}
							onOpenSource={openSource}
							onConnectGhl={handleConnectGhl}
						/>
					)}
				</div>
			)}
			<SourceFilePreviewDialog
				file={preview?.file ?? null}
				siblings={preview?.siblings}
				onSelect={(file) => setPreview((p) => (p ? { ...p, file } : null))}
				onClose={() => setPreview(null)}
			/>
		</div>
	);
};

// ── Account list ──────────────────────────────────────────────────────────────

const sourceGlyph = (kind: Source["kind"]) => {
	switch (kind) {
		case "shared":
			return HardDrive;
		default:
			return Cloud;
	}
};

const AccountRow: React.FC<{ source: Source; onOpen: (s: Source) => void }> = ({
	source,
	onOpen,
}) => {
	const Glyph = sourceGlyph(source.kind);
	return (
		<button
			onClick={() => onOpen(source)}
			className="flex items-center gap-2.5 px-2 py-1.5 rounded-lg hover:bg-background-elevated transition-colors text-left w-full group"
		>
			<div className="w-7 h-7 rounded bg-background-tertiary flex items-center justify-center shrink-0">
				<Glyph
					size={13}
					className={
						source.kind === "shared" ? "text-green-11" : "text-orange-11"
					}
				/>
			</div>
			<span className="flex-1 min-w-0 text-11px text-text-primary truncate">
				{source.name}
			</span>
			<ChevronRight size={13} className="text-text-muted shrink-0" />
		</button>
	);
};

const AccountList: React.FC<{
	loading: boolean;
	myAccounts: Source[];
	sharedAccounts: Source[];
	canConnectGhl: boolean;
	onOpenSource: (s: Source) => void;
	onConnectGhl: () => void;
}> = ({
	loading,
	myAccounts,
	sharedAccounts,
	canConnectGhl,
	onOpenSource,
	onConnectGhl,
}) => {
	const t = useTranslations("pipelineSources.cloudSourcesSection");
	if (loading && myAccounts.length === 0 && sharedAccounts.length === 0) {
		return (
			<div className="flex items-center justify-center py-6">
				<Loader2 size={16} className="animate-spin text-text-muted" />
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<div>
				<p className="text-9px font-semibold text-text-muted uppercase tracking-wider px-2 mb-1">
					{t("myAccounts")}
				</p>
				{myAccounts.length === 0 ? (
					<p className="text-10px text-text-muted px-2 py-1">
						{t("noAccounts")}
					</p>
				) : (
					<div className="flex flex-col">
						{myAccounts.map((s) => (
							<AccountRow
								key={`${s.kind}:${s.id}`}
								source={s}
								onOpen={onOpenSource}
							/>
						))}
					</div>
				)}
			</div>

			{sharedAccounts.length > 0 && (
				<div>
					<p className="text-9px font-semibold text-text-muted uppercase tracking-wider px-2 mb-1 flex items-center gap-1">
						<Users size={9} /> {t("sharedWithMe")}
					</p>
					<div className="flex flex-col">
						{sharedAccounts.map((s) => (
							<AccountRow
								key={`${s.kind}:${s.id}`}
								source={s}
								onOpen={onOpenSource}
							/>
						))}
					</div>
				</div>
			)}

			<div className="flex flex-wrap gap-1.5 px-1 pt-1">
				{canConnectGhl && (
					<button
						onClick={onConnectGhl}
						className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-border bg-background-tertiary hover:border-orange-8/50 hover:text-text-primary text-text-secondary text-10px font-medium transition-colors"
					>
						<Plus size={11} className="text-orange-11" /> {t("connectGhl")}
					</button>
				)}
			</div>
		</div>
	);
};

// ── Source folder browser ───────────────────────────────────────────────────

const SourceBrowser: React.FC<{
	source: Source;
	folderStack: Array<{ id: string; name: string }>;
	items: BrowseItem[];
	loading: boolean;
	error: string | null;
	importing: Set<string>;
	canWrite: boolean;
	uploading: boolean;
	creatingFolder: boolean;
	newFolderName: string;
	savingFolder: boolean;
	mutationError: string | null;
	deleting: Set<string>;
	onBack: () => void;
	onCrumb: (index: number) => void;
	onEnterFolder: (folder: BrowseItem) => void;
	onImport: (item: BrowseItem) => void;
	onPreview: (item: BrowseItem) => void;
	onDeleteItem: (item: BrowseItem) => void;
	onMoved: () => void;
	onDeleteCurrentFolder: () => void;
	onUploadFiles: (files: FileList | null) => void;
	onStartCreateFolder: () => void;
	onCancelCreateFolder: () => void;
	onFolderNameChange: (value: string) => void;
	onConfirmCreateFolder: () => void;
}> = ({
	source,
	folderStack,
	items,
	loading,
	error,
	importing,
	canWrite,
	uploading,
	creatingFolder,
	newFolderName,
	savingFolder,
	mutationError,
	deleting,
	onBack,
	onCrumb,
	onEnterFolder,
	onImport,
	onPreview,
	onDeleteItem,
	onMoved,
	onDeleteCurrentFolder,
	onUploadFiles,
	onStartCreateFolder,
	onCancelCreateFolder,
	onFolderNameChange,
	onConfirmCreateFolder,
}) => {
	const t = useTranslations("pipelineSources.cloudSourcesSection");
	const uploadInputRef = React.useRef<HTMLInputElement | null>(null);
	const currentFolder =
		folderStack.length > 0 ? folderStack[folderStack.length - 1] : null;
	const isDeletingCurrentFolder = currentFolder
		? deleting.has(currentFolder.id)
		: false;
	return (
		<div className="flex flex-col">
			{/* Breadcrumb */}
			<div className="flex items-center gap-0.5 mb-2 flex-wrap">
				<button
					onClick={onBack}
					className="inline-flex items-center gap-0.5 p-1 pr-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-secondary transition-colors"
					title={t("backToAccounts")}
				>
					<ChevronLeft size={13} />
					<span className="text-10px font-medium">{t("accounts")}</span>
				</button>
				{folderStack.map((crumb, i) => (
					<React.Fragment key={crumb.id}>
						{i > 0 && (
							<ChevronRight size={10} className="text-text-muted mx-0.5" />
						)}
						<button
							onClick={() => onCrumb(i)}
							className={`text-10px px-1.5 py-0.5 rounded transition-colors truncate max-w-ui-110 ${
								i === folderStack.length - 1
									? "text-text-primary font-medium bg-background-tertiary"
									: "text-text-muted hover:text-text-secondary"
							}`}
						>
							{crumb.name}
						</button>
					</React.Fragment>
				))}
			</div>

			{/* Upload / new-folder toolbar (write-enabled sources only) */}
			{canWrite && (
				<div className="mb-2">
					<div className="flex items-center gap-1.5">
						<input
							ref={uploadInputRef}
							type="file"
							multiple
							className="hidden"
							onChange={(e) => {
								onUploadFiles(e.target.files);
								if (uploadInputRef.current) uploadInputRef.current.value = "";
							}}
						/>
						<button
							onClick={() => uploadInputRef.current?.click()}
							disabled={uploading || savingFolder}
							className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border border-border bg-background-tertiary hover:border-primary/50 hover:text-text-primary text-text-secondary text-10px font-medium transition-colors disabled:opacity-50"
						>
							{uploading ? (
								<Loader2 size={11} className="animate-spin" />
							) : (
								<Upload size={11} />
							)}
							{t("upload")}
						</button>
						<button
							onClick={onStartCreateFolder}
							disabled={uploading || savingFolder || creatingFolder}
							className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border border-border bg-background-tertiary hover:border-primary/50 hover:text-text-primary text-text-secondary text-10px font-medium transition-colors disabled:opacity-50"
						>
							<FolderPlus size={11} /> {t("newFolder")}
						</button>
						{folderStack.length > 1 && (
							<button
								onClick={onDeleteCurrentFolder}
								disabled={uploading || savingFolder || isDeletingCurrentFolder}
								title={t("deleteThisFolderTitle")}
								className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border border-border bg-background-tertiary hover:border-red-8/50 hover:text-red-11 text-text-secondary text-10px font-medium transition-colors disabled:opacity-50"
							>
								{isDeletingCurrentFolder ? (
									<Loader2 size={11} className="animate-spin" />
								) : (
									<Trash2 size={11} />
								)}
								{t("deleteFolder")}
							</button>
						)}
					</div>

					{creatingFolder && (
						<div className="flex items-center gap-1.5 mt-1.5">
							<input
								autoFocus
								type="text"
								value={newFolderName}
								onChange={(e) => onFolderNameChange(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") onConfirmCreateFolder();
									if (e.key === "Escape") onCancelCreateFolder();
								}}
								placeholder={t("folderName")}
								className="flex-1 min-w-0 px-2 py-1 rounded-lg bg-background-tertiary border border-border text-11px text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50"
							/>
							<button
								onClick={onConfirmCreateFolder}
								disabled={savingFolder || !newFolderName.trim()}
								className="p-1.5 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary transition-colors disabled:opacity-50"
								title={t("createFolder")}
							>
								{savingFolder ? (
									<Loader2 size={12} className="animate-spin" />
								) : (
									<Check size={12} />
								)}
							</button>
							<button
								onClick={onCancelCreateFolder}
								disabled={savingFolder}
								className="p-1.5 rounded-lg hover:bg-background-tertiary text-text-muted hover:text-text-secondary transition-colors disabled:opacity-50"
								title={t("cancel")}
							>
								<X size={12} />
							</button>
						</div>
					)}

					{mutationError && (
						<div className="flex items-center gap-1.5 mt-1.5 text-10px text-red-11">
							<AlertCircle size={11} /> {mutationError}
						</div>
					)}
				</div>
			)}

			{loading ? (
				<div className="flex items-center justify-center py-6">
					<Loader2 size={16} className="animate-spin text-text-muted" />
				</div>
			) : error ? (
				<div className="flex items-center gap-2 py-3 px-2 text-10px text-red-11">
					<AlertCircle size={12} /> {error}
				</div>
			) : items.length === 0 ? (
				<div className="flex flex-col items-center justify-center py-6 text-center">
					<FolderOpen size={18} className="text-text-muted/40 mb-1" />
					<p className="text-10px text-text-muted">{t("noMediaInFolder")}</p>
				</div>
			) : (
				<div className="flex flex-col">
					{items.map((item) => {
						const Icon =
							item.type === "folder" ? FolderOpen : mediaIcon(item.mediaType);
						const isImp = importing.has(item.id);
						const isDel = deleting.has(item.id);
						const previewFile = browseItemPreview(
							item,
							providerForKind(source.kind),
							writeSourceId(source),
						);
						return (
							<div
								key={item.id}
								className="flex items-center rounded-lg hover:bg-background-elevated transition-colors group"
							>
								<button
									onClick={() =>
										item.type === "folder"
											? onEnterFolder(item)
											: onImport(item)
									}
									disabled={isImp || isDel}
									className="flex items-center gap-2.5 px-2 py-1.5 text-left flex-1 min-w-0 disabled:opacity-60"
								>
									<div
										className={`w-8 h-8 rounded flex items-center justify-center shrink-0 ${
											item.type === "folder"
												? "bg-yellow-9/10"
												: "bg-background-tertiary"
										}`}
									>
										<Icon
											size={13}
											className={
												item.type === "folder"
													? "text-yellow-11"
													: "text-text-muted"
											}
										/>
									</div>
									<div className="flex-1 min-w-0">
										<p className="text-11px text-text-primary truncate font-medium" title={item.name}>
											{shownFileName(item.name)}
										</p>
										<p className="text-9px text-text-muted truncate">
											{item.type === "folder"
												? t("folder")
												: formatSize(item.size)}
										</p>
									</div>
									{item.type === "folder" ? (
										<ChevronRight
											size={13}
											className="text-text-muted shrink-0"
										/>
									) : (
										<span className="p-1.5 rounded bg-primary/10 group-hover:bg-primary/20 transition-colors shrink-0">
											{isImp ? (
												<Loader2
													size={12}
													className="animate-spin text-primary"
												/>
											) : (
												<Plus size={12} className="text-primary" />
											)}
										</span>
									)}
								</button>
								{item.type === "file" &&
									canEditSourceInDocument(previewFile) && (
										<button
											type="button"
											title={t("editInDocument")}
											onClick={() =>
												openSourceInDocumentEditor(previewFile, {
													parentFolderId: currentFolder?.id,
												})
											}
											className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
										>
											<Pencil size={12} />
										</button>
									)}
								{item.type === "file" && canPreviewSourceFile(previewFile) && (
									<button
										type="button"
										title={t("preview")}
										onClick={() => onPreview(item)}
										className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
									>
										<Eye size={12} />
									</button>
								)}
								{canWrite && item.type === "file" && (
									<MoveSourceFileButton
										provider={providerForKind(source.kind)}
										sourceId={writeSourceId(source)}
										sourceName={source.name}
										fileId={item.id}
										fileName={item.name}
										currentFolderId={
											currentFolder?.id ?? ""
										}
										onMoved={onMoved}
									/>
								)}
								{canWrite && (
									<button
										onClick={() => onDeleteItem(item)}
										disabled={isDel || isImp}
										title={
											item.type === "folder"
												? t("deleteFolderTitle")
												: t("deleteFile")
										}
										className="p-1.5 mr-1.5 rounded text-text-muted hover:text-red-11 hover:bg-red-10/10 transition-colors shrink-0 disabled:opacity-50"
									>
										{isDel ? (
											<Loader2 size={12} className="animate-spin" />
										) : (
											<Trash2 size={12} />
										)}
									</button>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
};
