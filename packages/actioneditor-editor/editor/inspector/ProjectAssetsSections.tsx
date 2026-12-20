/**
 * The project's assets, as Inspector sections.
 *
 * Everything here is about the project rather than the selection: the media
 * library, the recorder, cloud storage and the project's folder tree. It sits
 * above the per-clip sections because it answers "what do I have to work with"
 * — a question that still has an answer when nothing is selected.
 *
 * The one thing that is deliberately *not* shared with the rest of the panel is
 * selection. Clicking a library thumbnail highlights it locally and nothing
 * more; pushing the media id into the global selection would clear the clip
 * whose properties are being edited two sections down, and take the swap
 * affordance with it.
 */

import type { MediaItem } from "@actioneditor/core";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
	Input,
} from "@actioneditor/ui";
import {
	AlertTriangle,
	ArrowLeftRight,
	ChevronRight,
	Download,
	ExternalLink,
	Film,
	FolderOpen,
	FolderPlus,
	Grid2x2,
	HardDrive,
	Image as ImageIcon,
	LayoutGrid,
	List,
	Music,
	Plus,
	RefreshCw,
	Search,
	Sparkles,
	Trash2,
	Upload,
} from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
	adoptMediaUrl,
	persistImportedMedia,
} from "../../services/local-media-persist";
import { importCloudFile } from "../../services/source-timeline-add";
import { saveFileHandle } from "../../services/media-storage";
import { saveBlobToComputer } from "../../services/save-to-computer";
import { useGenerateVideoStore } from "../../stores/generate-video-store";
import { toast } from "../../stores/notification-store";
import type { ProjectMediaItem } from "../../stores/project-media-store";
import {
	useHasLibrary,
	useProjectMediaStore,
} from "../../stores/project-media-store";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";
import { CloudSourcesSection } from "../CloudSourcesSection";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import {
	filterMediaLibrary,
	mediaLibraryEmptyState,
} from "./media-library-search";
import { GraphicsLibraryPanel } from "../GraphicsLibraryPanel";
import { useGraphicsSelectionStore } from "../motion/graphics-selection-store";
import { AspectRatioMatchDialog } from "../dialogs/AspectRatioMatchDialog";
import { GenerateImageButton } from "../GenerateImageButton";
import {
	LibraryFilePicker,
	type LibraryPickedFile,
} from "../LibraryFilePicker";
import { MediaRecordPanel } from "../MediaRecordPanel";
import { MoveSourceFileButton } from "../MoveSourceFileButton";
import { ScreenRecorder } from "../ScreenRecorder";
import { StorageDestinationChips } from "../StorageDestinationChips";
import { Section } from "./Section";

/** Bodymovin documents, which become a graphics clip rather than a media item. */
const LOTTIE_FILE_PATTERN = /\.(lottie|json)$/i;

type MediaViewMode = "large" | "small" | "list";

const formatDuration = (seconds: number): string => {
	const mins = Math.floor(seconds / 60);
	const secs = Math.floor(seconds % 60);
	return `${mins.toString().padStart(2, "0")}:${secs
		.toString()
		.padStart(2, "0")}`;
};

const formatFileSize = (bytes?: number) => {
	if (!bytes) return null;
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** One file in the library. Exported for the keyboard timeline's browser test. */
export const MediaThumbnail: React.FC<{
	item: MediaItem;
	isSelected: boolean;
	viewMode: MediaViewMode;
	onSelect: () => void;
	onDelete: () => void;
	onReplace: () => void;
	onDragStart: (e: React.DragEvent) => void;
	onAddToTimeline: () => void;
	onLocalMotion?: () => void;
	onLocalTalk?: () => void;
	onSwap?: () => void;
	/** Put the bytes on this computer. Omitted when the item has none here. */
	onDownload?: () => void;
}> = ({
	item,
	isSelected,
	viewMode,
	onSelect,
	onDelete,
	onReplace,
	onDragStart,
	onAddToTimeline,
	onLocalMotion,
	onLocalTalk,
	onSwap,
	onDownload,
}) => {
	const t = useTranslations("inspector.assets");
	const [hovered, setIsHovered] = useState(false);
	// A file is a Tab stop: Enter adds it to the timeline, as a double click
	// does, and its buttons show while the focus is on it or on one of them.
	const [focusWithin, setFocusWithin] = useState(false);
	const isHovered = hovered || focusWithin;
	const keyboardProps = {
		tabIndex: 0,
		role: "group",
		"aria-label": item.name,
		"data-library-item": item.id,
		onFocus: () => setFocusWithin(true),
		onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
			if (!e.currentTarget.contains(e.relatedTarget)) setFocusWithin(false);
		},
		onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
			if (e.target !== e.currentTarget || e.key !== "Enter") return;
			if (item.isPending || item.isPlaceholder || item.generationError) return;
			e.preventDefault();
			e.stopPropagation();
			onAddToTimeline();
		},
	};
	const keyboardRing =
		" focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-primary";

	const Icon =
		item.type === "audio" ? Music : item.type === "image" ? ImageIcon : Film;

	const formatResolution = () =>
		item.metadata?.width && item.metadata?.height
			? `${item.metadata.width}×${item.metadata.height}`
			: null;

	const iconColor =
		item.type === "video" ? "text-status-info/50" : "text-primary/50";

	const borderClass = item.generationError
		? "border-red-8 ring-1 ring-red-8/50"
		: item.isPending
			? "border-purple-8 ring-1 ring-purple-8/50"
			: item.isPlaceholder
				? isSelected
					? "border-yellow-8 ring-2 ring-yellow-8"
					: "border-yellow-8 ring-1 ring-yellow-8/50"
				: isSelected
					? "border-primary ring-1 ring-primary/50"
					: "border-border hover:border-text-secondary";

	const actions = (size: number, wrap: string) =>
		item.generationError ? (
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					onDelete();
				}}
				title={t("generationFailedRemove")}
				className={`${wrap} bg-red-9/20 hover:bg-red-10/40 transition-colors`}
			>
				<Trash2 size={size} className="text-red-11" />
			</button>
		) : item.isPending ? (
			<div title={t("generationInProgress")} className="p-2">
				<div className="h-5 w-5 animate-spin rounded-full border-2 border-purple-8 border-t-transparent" />
			</div>
		) : item.isPlaceholder ? (
			<>
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onReplace();
					}}
					title={t("chooseFile")}
					className={`${wrap} bg-yellow-9/20 hover:bg-yellow-10/40 transition-colors`}
				>
					<RefreshCw size={size} className="text-yellow-11" />
				</button>
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onDelete();
					}}
					title={t("delete")}
					className={`${wrap} bg-red-9/20 hover:bg-red-10/40 transition-colors`}
				>
					<Trash2 size={size} className="text-red-11" />
				</button>
			</>
		) : (
			<>
				{onSwap && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							onSwap();
						}}
						title={t("swapWithSelected")}
						className={`${wrap} bg-accent-9/20 hover:bg-accent-10/40 transition-colors`}
					>
						<ArrowLeftRight size={size} className="text-accent-11" />
					</button>
				)}
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onAddToTimeline();
					}}
					title={t("addToTimeline")}
					className={`${wrap} bg-primary/20 hover:bg-primary/40 transition-colors`}
				>
					<Plus size={size} className="text-primary" />
				</button>
				{onDownload && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							onDownload();
						}}
						title={t("saveToComputer")}
						className={`${wrap} bg-sky-9/20 hover:bg-sky-10/40 transition-colors`}
					>
						<Download size={size} className="text-sky-11" />
					</button>
				)}
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onDelete();
					}}
					title={t("delete")}
					className={`${wrap} bg-red-9/20 hover:bg-red-10/40 transition-colors`}
				>
					<Trash2 size={size} className="text-red-11" />
				</button>
			</>
		);

	const menu = (
		<ContextMenuContent>
			{item.type === "image" && onLocalMotion && (
				<ContextMenuItem onClick={onLocalMotion}>
					<Sparkles size={13} className="mr-2 text-teal-11" />
					{t("animateLocally")}
				</ContextMenuItem>
			)}
			{item.type === "image" && onLocalTalk && (
				<ContextMenuItem onClick={onLocalTalk}>
					<Sparkles size={13} className="mr-2 text-sky-11" />
					{t("makeTalkLocally")}
				</ContextMenuItem>
			)}
			{onSwap && (
				<ContextMenuItem onClick={onSwap}>
					<ArrowLeftRight size={13} className="mr-2 text-accent-11" />
					{t("swapWithSelectedMenu")}
				</ContextMenuItem>
			)}
			<ContextMenuItem onClick={onAddToTimeline}>
				<Plus size={13} className="mr-2" />
				{t("addToTimelineMenu")}
			</ContextMenuItem>
			{onDownload && (
				<ContextMenuItem onClick={onDownload}>
					<Download size={13} className="mr-2 text-sky-11" />
					{t("saveToComputer")}
				</ContextMenuItem>
			)}
			<ContextMenuItem
				onClick={onDelete}
				className="text-red-11 focus:text-red-11"
			>
				<Trash2 size={13} className="mr-2" />
				{t("delete")}
			</ContextMenuItem>
		</ContextMenuContent>
	);

	if (viewMode === "list") {
		return (
			<ContextMenu>
				<ContextMenuTrigger asChild>
					{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click to select, double-click to add and drag are mouse shortcuts; the keyboard path is the item's own Tab stop from the keyboard timeline (keyboardProps: Enter adds it, its buttons show on focus, the menu key opens this context menu) */}
					<div
						{...keyboardProps}
						draggable
						onDragStart={onDragStart}
						onClick={onSelect}
						onDoubleClick={(e) => {
							e.stopPropagation();
							onAddToTimeline();
						}}
						onMouseEnter={() => setIsHovered(true)}
						onMouseLeave={() => setIsHovered(false)}
						className={`flex items-center gap-3 px-2 py-1.5 rounded-lg border-2 cursor-pointer transition-all group ${borderClass}${keyboardRing}`}
					>
						<div className="w-12 h-8 rounded bg-background-tertiary relative overflow-hidden flex-shrink-0">
							{item.thumbnailUrl ? (
								<img
									src={item.thumbnailUrl}
									alt={item.name}
									className="w-full h-full object-cover"
								/>
							) : (
								<div className="w-full h-full flex items-center justify-center">
									<Icon size={14} className={iconColor} />
								</div>
							)}
						</div>

						<div className="flex-1 min-w-0">
							<div
								className={`text-11px truncate font-medium ${
									isSelected ? "text-primary" : "text-text-primary"
								}`}
								title={item.name}
							>
								{item.name}
							</div>
							<div className="flex items-center gap-1.5 text-9px text-text-muted">
								{item.metadata?.duration ? (
									<span>{formatDuration(item.metadata.duration)}</span>
								) : null}
								{formatResolution() && <span>{formatResolution()}</span>}
								{formatFileSize(item.metadata?.fileSize) && (
									<span>{formatFileSize(item.metadata?.fileSize)}</span>
								)}
							</div>
						</div>

						{isHovered && (
							<div className="flex items-center gap-1 flex-shrink-0">
								{actions(12, "p-1 rounded")}
							</div>
						)}
					</div>
				</ContextMenuTrigger>
				{menu}
			</ContextMenu>
		);
	}

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<div className="flex flex-col">
					{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click to select, double-click to add and drag are mouse shortcuts; the keyboard path is the item's own Tab stop from the keyboard timeline (keyboardProps: Enter adds it, its buttons show on focus, the menu key opens this context menu) */}
					<div
						{...keyboardProps}
						draggable
						onDragStart={onDragStart}
						onClick={onSelect}
						onDoubleClick={(e) => {
							e.stopPropagation();
							onAddToTimeline();
						}}
						onMouseEnter={() => setIsHovered(true)}
						onMouseLeave={() => setIsHovered(false)}
						className={`aspect-video bg-background-tertiary rounded-lg border-2 relative group cursor-pointer transition-all overflow-hidden shadow-sm ${borderClass}${keyboardRing}`}
					>
						{item.thumbnailUrl ? (
							<img
								src={item.thumbnailUrl}
								alt={item.name}
								className="w-full h-full object-cover"
							/>
						) : (
							<div className="absolute inset-0 flex items-center justify-center bg-background-tertiary">
								<Icon
									size={viewMode === "small" ? 16 : 24}
									className={iconColor}
								/>
							</div>
						)}

						{item.generationError && (
							<div className="absolute top-1 left-1 px-1.5 py-0.5 bg-red-9 rounded text-8px text-white font-bold flex items-center gap-1">
								<AlertTriangle size={8} />
								{t("badgeFailed")}
							</div>
						)}
						{!item.generationError && item.isPending && (
							<div className="absolute top-1 left-1 px-1.5 py-0.5 bg-purple-9 rounded text-8px text-white font-bold flex items-center gap-1">
								<div className="h-2 w-2 animate-spin rounded-full border border-white border-t-transparent" />
								{t("badgeAi")}
							</div>
						)}
						{!item.generationError && !item.isPending && item.isPlaceholder && (
							<div className="absolute top-1 left-1 px-1.5 py-0.5 bg-yellow-9 rounded text-8px text-black font-bold flex items-center gap-1">
								<AlertTriangle size={10} />
								{t("badgeMissing")}
							</div>
						)}
						{item.metadata?.duration ? (
							<div className="absolute bottom-1 right-1 px-1.5 py-0.5 bg-black/70 rounded text-9px text-white font-mono">
								{formatDuration(item.metadata.duration)}
							</div>
						) : null}

						{isHovered && (
							<div className="absolute inset-0 bg-black/40 backdrop-blur-[1px] flex items-center justify-center gap-2 animate-in fade-in duration-200">
								{actions(14, "p-2 rounded-full backdrop-blur-sm")}
							</div>
						)}
					</div>

					<div className="mt-1.5 px-0.5">
						<div
							className={`text-10px truncate font-medium ${
								isSelected ? "text-primary" : "text-text-primary"
							}`}
							title={item.name}
						>
							{item.name}
						</div>
					</div>
				</div>
			</ContextMenuTrigger>
			{menu}
		</ContextMenu>
	);
};

export const ProjectAssetsSections: React.FC = () => {
	const t = useTranslations("inspector.assets");
	const fileInputRef = useRef<HTMLInputElement>(null);
	/** Missing library item the cloud browser should fill. */
	const [relinkPickerFor, setRelinkPickerFor] = useState<string | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [isDragOver, setIsDragOver] = useState(false);
	const [isImporting, setIsImporting] = useState(false);
	const [importProgress, setImportProgress] = useState("");
	const [showOnlyMissing, setShowOnlyMissing] = useState(false);
	const [mediaViewMode, setMediaViewMode] = useState<MediaViewMode>("small");
	const [isScreenRecorderOpen, setIsScreenRecorderOpen] = useState(false);
	const [isNewFolderMode, setIsNewFolderMode] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	/** Library highlight only — deliberately not the global clip selection. */
	const [highlightedMediaId, setHighlightedMediaId] = useState<string | null>(
		null,
	);
	// The Motion graphics panel fills a kind's MEDIA slot from this highlight.
	useEffect(() => {
		useGraphicsSelectionStore.getState().setHighlightedMediaId(highlightedMediaId);
	}, [highlightedMediaId]);
	const [showAspectRatioDialog, setShowAspectRatioDialog] = useState(false);
	const [aspectRatioDialogData, setAspectRatioDialogData] = useState<{
		videoWidth: number;
		videoHeight: number;
		itemToAdd: MediaItem;
	} | null>(null);

	const hasLibrary = useHasLibrary();
	const {
		projectMedia,
		isLoadingMedia,
		folders,
		currentFolderId,
		breadcrumb,
		navigateToFolder,
		createFolder,
		moveMedia,
		fetchProjectMedia,
		fetchFolders,
	} = useProjectMediaStore();
	// The library is the signed-in person's own, so they can always move in it.
	const canMoveProjectMedia = true;

	useEffect(() => {
		if (hasLibrary) {
			fetchProjectMedia();
			fetchFolders();
		}
	}, [hasLibrary, currentFolderId, fetchProjectMedia, fetchFolders]);

	const currentFolders = folders.filter((f) => f.parent_id === currentFolderId);

	const {
		project,
		importMedia,
		createLottieClip,
		deleteMedia,
		replaceMediaAsset,
		updateSettings,
		swapClipMedia,
	} = useProjectStore();
	const mediaItems = project.mediaLibrary.items;

	const { select, startDrag, getSelectedClipIds } = useUIStore();

	const selectedClipIds = getSelectedClipIds();
	const selectedClipInfo = React.useMemo(() => {
		if (selectedClipIds.length !== 1) return null;
		const clipId = selectedClipIds[0];
		for (const track of project.timeline.tracks) {
			const clip = track.clips.find((c) => c.id === clipId);
			if (clip) {
				const mediaItem = project.mediaLibrary.items.find(
					(m) => m.id === clip.mediaId,
				);
				return {
					clipId,
					mediaId: clip.mediaId,
					trackType: track.type,
					mediaType: mediaItem?.type,
				};
			}
		}
		return null;
	}, [selectedClipIds, project.timeline.tracks, project.mediaLibrary.items]);

	/**
	 * Put a talking portrait on the timeline driven by this still, and select it.
	 * Everything else about the render — script, voice, size — is authored on the
	 * clip, so this only has to get the user to the clip's own sections with the
	 * still already chosen.
	 */
	const addTalkingPortraitFrom = useCallback(
		async (stillMediaId: string) => {
			try {
				const { placeTalkingPortraitAtPlayhead } = await import(
					"../../services/ai-scene-actions"
				);
				const { clipId, trackId, startTime } =
					await placeTalkingPortraitAtPlayhead({
						playhead: useTimelineStore.getState().playheadPosition,
						stillMediaId,
					});
				select({ type: "clip", id: clipId, trackId });
				useTimelineStore.getState().revealTime(startTime);
				toast.success(t("talkingPortraitTitle"), t("talkingPortraitBody"));
			} catch (err) {
				toast.error(
					t("couldNotAdd"),
					err instanceof Error ? err.message : String(err),
				);
			}
		},
		[select, t],
	);

	/** Whether a library item can stand in for the selected clip's footage. */
	const isSwapCompatible = useCallback(
		(libraryItemType: string) => {
			if (!selectedClipInfo) return false;
			const { trackType } = selectedClipInfo;
			if (trackType === "video" || trackType === "image") {
				return libraryItemType === "video" || libraryItemType === "image";
			}
			if (trackType === "audio") return libraryItemType === "audio";
			return false;
		},
		[selectedClipInfo],
	);

	const missingAssetsCount = mediaItems.filter(
		(item) => item.isPlaceholder,
	).length;

	// The box searches file names in this project's library (and Cloud Sources
	// below, with the same words). Clips on the timeline, titles included, are
	// not library files, so an empty result says so rather than showing the
	// empty library's import box (media-library-search.ts).
	const trimmedSearch = searchQuery.trim();
	const filteredItems = filterMediaLibrary(mediaItems, {
		query: trimmedSearch,
		onlyMissing: showOnlyMissing,
	});
	const mediaEmptyState = mediaLibraryEmptyState({
		libraryCount: mediaItems.length,
		shownCount: filteredItems.length,
		query: trimmedSearch,
		onlyMissing: showOnlyMissing,
	});

	const handleFileImport = useCallback(
		async (files: FileList | null) => {
			if (!files || files.length === 0) return;

			setIsImporting(true);
			const fileArray = Array.from(files);

			try {
				for (let i = 0; i < fileArray.length; i++) {
					const file = fileArray[i];
					setImportProgress(
						t("importing", { name: file.name, index: i + 1, total: fileArray.length }),
					);

					// A Lottie is a document, not footage: the demuxer would reject it.
					// The JSON goes straight onto a graphics clip, which also means it is
					// saved inside the project and still renders with the file gone.
					if (LOTTIE_FILE_PATTERN.test(file.name)) {
						try {
							const animationJson = JSON.parse(await file.text());
							await createLottieClip({ animationJson });
						} catch (error) {
							console.error(
								`[ProjectAssets] ${file.name} is not a Lottie document:`,
								error,
							);
						}
						continue;
					}

					const result = await importMedia(file);

					if (result.success && result.actionId) {
						// The upload every file from this computer gets
						// (services/local-media-persist.ts): the enabled destinations,
						// the open folder, the library row labelled with what the
						// decode found (an .mp4 holding only sound is audio), the URL
						// put on the item so the saved template keeps the file, its
						// progress and failure shown, and a save that waits for it.
						// With no project selected it is still uploaded (no library
						// row), where it used to stay a blob and save as a placeholder.
						void persistImportedMedia(result.actionId, file);
					}
				}
			} catch (error) {
				console.error("Import failed:", error);
			} finally {
				setIsImporting(false);
				setImportProgress("");
			}
		},
		[importMedia, createLottieClip, t],
	);

	const handleDrop = useCallback(
		async (e: React.DragEvent) => {
			e.preventDefault();
			setIsDragOver(false);

			// Capture handles before the files are consumed, so a relink later can
			// reopen them without asking for the folder again.
			if ("getAsFileSystemHandle" in DataTransferItem.prototype) {
				const handlePromises = Array.from(e.dataTransfer.items)
					.filter((item) => item.kind === "file")
					.map(async (item) => {
						try {
							const handle = await (
								item as DataTransferItem & {
									getAsFileSystemHandle(): Promise<FileSystemHandle>;
								}
							).getAsFileSystemHandle();
							if (handle.kind === "file") {
								const fileHandle = handle as FileSystemFileHandle;
								const file = await fileHandle.getFile();
								await saveFileHandle(file.name, file.size, fileHandle);
							}
						} catch {
							// Best-effort.
						}
					});
				await Promise.all(handlePromises);
			}

			handleFileImport(e.dataTransfer.files);
		},
		[handleFileImport],
	);

	const handleDeleteItem = useCallback(
		async (itemId: string) => {
			await deleteMedia(itemId);
		},
		[deleteMedia],
	);

	const handleReplaceAsset = useCallback(
		async (itemId: string) => {
			const input = document.createElement("input");
			input.type = "file";
			input.accept = "video/*,audio/*,image/*";
			input.onchange = async (e) => {
				const file = (e.target as HTMLInputElement).files?.[0];
				if (file) {
					setIsImporting(true);
					setImportProgress(t("replacingAsset"));
					try {
						// Uploads first, so the saved template points at the new
						// file (services/replace-media-file.ts).
						const { replaceMediaWithFile } = await import(
							"../../services/replace-media-file"
						);
						const result = await replaceMediaWithFile(itemId, file);
						if (!result.success) {
							toast.error(
								t("replaceFailed"),
								result.error?.message || t("unknownError"),
							);
						}
					} catch (error) {
						console.error("Asset replacement failed:", error);
					} finally {
						setIsImporting(false);
						setImportProgress("");
					}
				}
			};
			input.click();
		},
		[t],
	);

	const relinkFromUrl = useCallback(
		async (
			placeholderId: string,
			url: string,
			name: string,
			mimeType?: string,
		) => {
			// box:// is an old placeholder some saved rows still carry: not an address.
			if (!url || url.startsWith("box://")) {
				toast.error(t("noLinkTitle"), t("noLinkPickAgain"));
				return;
			}
			setIsImporting(true);
			setImportProgress(t("relinking", { name }));
			try {
				const res = await fetch(url);
				if (!res.ok) throw new Error(`Download failed (${res.status})`);
				const blob = await res.blob();
				const file = new File([blob], name, {
					type: mimeType || blob.type || "application/octet-stream",
				});
				await replaceMediaAsset(placeholderId, file, undefined, {
					relink: true,
					originalUrl: url,
				});
				toast.success(t("relinked"), name);
				const stillMissing = useProjectStore
					.getState()
					.project.mediaLibrary.items.filter(
						(item) =>
							item.isPlaceholder &&
							!item.isPending &&
							!item.generationError &&
							item.id !== placeholderId,
					);
				if (stillMissing.length > 0) {
					setHighlightedMediaId(stillMissing[0].id);
				}
			} catch (err) {
				toast.error(
					t("couldNotRelink"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				setIsImporting(false);
				setImportProgress("");
			}
		},
		[replaceMediaAsset, t],
	);

	const openCloudRelink = useCallback(() => {
		const missing = useProjectStore
			.getState()
			.project.mediaLibrary.items.filter(
				(item) =>
					item.isPlaceholder && !item.isPending && !item.generationError,
			);
		const selected =
			missing.find((item) => item.id === highlightedMediaId) ?? missing[0];
		if (!selected) return;
		setHighlightedMediaId(selected.id);
		setRelinkPickerFor(selected.id);
	}, [highlightedMediaId]);

	const relinkFromProjectFile = useCallback(
		async (placeholderId: string, item: ProjectMediaItem) => {
			if (!item.url) {
				toast.error(t("noLinkTitle"), t("noLinkPickOther"));
				return;
			}
			await relinkFromUrl(
				placeholderId,
				item.url,
				item.name,
				item.mime_type ?? undefined,
			);
		},
		[relinkFromUrl, t],
	);

	const handleItemDragStart = useCallback(
		(e: React.DragEvent, item: MediaItem) => {
			e.dataTransfer.setData(
				"application/json",
				JSON.stringify({ mediaId: item.id }),
			);
			e.dataTransfer.effectAllowed = "copy";
			startDrag("media", { mediaId: item.id, mediaType: item.type });
		},
		[startDrag],
	);

	const addMediaToTimeline = useCallback(async (item: MediaItem) => {
		const store = useProjectStore.getState();

		// A model has no frames to lay down, so it becomes an object inside a 3D
		// scene — creating the scene first when the project has none, since an
		// object with nowhere to live would silently render nothing.
		if (item.type === "model") {
			await store.addObject3DClipFromMedia(item.id, item.name);
			return;
		}

		await store.addClipToNewTrack(item.id);
	}, []);

	const handleConfirmAspectRatioMatch = useCallback(async () => {
		if (!aspectRatioDialogData) return;
		await updateSettings({
			width: aspectRatioDialogData.videoWidth,
			height: aspectRatioDialogData.videoHeight,
		});
		const itemToAdd = aspectRatioDialogData.itemToAdd;
		setShowAspectRatioDialog(false);
		setAspectRatioDialogData(null);
		await addMediaToTimeline(itemToAdd);
	}, [aspectRatioDialogData, updateSettings, addMediaToTimeline]);

	const handleCancelAspectRatioMatch = useCallback(async () => {
		if (!aspectRatioDialogData) return;
		const itemToAdd = aspectRatioDialogData.itemToAdd;
		setShowAspectRatioDialog(false);
		setAspectRatioDialogData(null);
		await addMediaToTimeline(itemToAdd);
	}, [aspectRatioDialogData, addMediaToTimeline]);

	const handleAddToTimeline = useCallback(
		async (item: MediaItem) => {
			const { project: currentProject } = useProjectStore.getState();
			const tracks = currentProject.timeline.tracks;
			const hasClips = tracks.some((track) => track.clips.length > 0);

			if (
				!hasClips &&
				item.type === "video" &&
				item.metadata?.width &&
				item.metadata?.height
			) {
				const videoWidth = item.metadata.width;
				const videoHeight = item.metadata.height;
				if (
					videoWidth !== currentProject.settings.width ||
					videoHeight !== currentProject.settings.height
				) {
					setAspectRatioDialogData({
						videoWidth,
						videoHeight,
						itemToAdd: item,
					});
					setShowAspectRatioDialog(true);
					return;
				}
			}

			await addMediaToTimeline(item);
		},
		[addMediaToTimeline],
	);

	const triggerFileInput = useCallback(() => {
		fileInputRef.current?.click();
	}, []);

	const handleScreenRecordingComplete = useCallback(
		async (screenBlob: Blob, webcamBlob?: Blob) => {
			const getExtFromMime = (mime: string): string => {
				if (mime.includes("mp4")) return "mp4";
				if (mime.includes("ogg")) return "ogg";
				return "webm";
			};
			const screenMime = screenBlob.type || "video/webm";
			const ts = Date.now();
			const screenFilename = `screen-recording-${ts}.${getExtFromMime(screenMime)}`;
			const screenFile = new File([screenBlob], screenFilename, {
				type: screenMime,
			});
			const screenResult = await importMedia(screenFile);

			const enabledDests = useProjectMediaStore
				.getState()
				.storageDestinations.filter((d) => d.enabled);
			const fId = useProjectMediaStore.getState().currentFolderId;
			const { uploadAndPersistRecording } = await import(
				"../../services/recording-persist"
			);
			uploadAndPersistRecording({
				blob: screenBlob,
				filename: screenFilename,
				contentType: screenMime,
				mediaItemId: screenResult.actionId || undefined,
				storageDestinations: enabledDests,
				folderId: fId,
			})
				.then(() => useProjectMediaStore.getState().fetchProjectMedia())
				.catch((err) =>
					console.warn(
						"[ProjectAssets] Screen recording upload+persist failed:",
						err,
					),
				);

			if (webcamBlob) {
				const webcamMime = webcamBlob.type || "video/webm";
				const webcamFilename = `webcam-recording-${ts}.${getExtFromMime(webcamMime)}`;
				const webcamFile = new File([webcamBlob], webcamFilename, {
					type: webcamMime,
				});
				const webcamResult = await importMedia(webcamFile);

				uploadAndPersistRecording({
					blob: webcamBlob,
					filename: webcamFilename,
					contentType: webcamMime,
					mediaItemId: webcamResult.actionId || undefined,
					storageDestinations: enabledDests,
					folderId: fId,
				})
					.then(() => useProjectMediaStore.getState().fetchProjectMedia())
					.catch((err) =>
						console.warn(
							"[ProjectAssets] Webcam recording upload+persist failed:",
							err,
						),
					);
			}
		},
		[importMedia],
	);

	/** Import a resolved cloud media URL (GHL/shared) into the local library. */
	const handleImportCloudUrl = useCallback(
		async (url: string, name: string, mimeType?: string) => {
			// The template keeps the file by its URL; with none a clip using it
			// saved as a placeholder. A link that expires is kept by a copy in
			// the person's storage, as for a file from this computer. The same
			// import a Sources row dragged onto the timeline makes
			// (services/source-timeline-add.ts). As before, a failed download is an
			// error here and a file the import refuses is left out.
			const imported = await importCloudFile(url, name, mimeType, {
				importMedia: (file) => importMedia(file),
			});
			if (!imported.ok && imported.stage === "download") throw new Error(imported.error);
		},
		[importMedia],
	);

	/** Pull a project-media entry down into the editable local library. */
	const importProjectMediaItem = useCallback(
		(item: ProjectMediaItem) => {
			const missing = useProjectStore
				.getState()
				.project.mediaLibrary.items.filter(
					(m) => m.isPlaceholder && !m.isPending && !m.generationError,
				);
			const selected = missing.find((m) => m.id === highlightedMediaId);
			if (selected) {
				void relinkFromProjectFile(selected.id, item);
				return;
			}
			const rowUrl = item.url;
			// box:// is an old placeholder some saved rows still carry.
			if (!rowUrl || rowUrl.startsWith("box://")) return;
			fetch(rowUrl)
				.then((r) => r.blob())
				.then(async (blob) => {
					const file = new File([blob], item.name, {
						type: item.mime_type || "application/octet-stream",
					});
					const imported = await importMedia(file);
					// The row's URL is where the file lives: the template keeps it by
					// that, where the bytes alone saved as a placeholder.
					if (imported.success && imported.actionId) {
						adoptMediaUrl(imported.actionId, rowUrl);
					}
				})
				.catch((err) =>
					console.warn("[ProjectAssets] Failed to import project media:", err),
				);
		},
		[importMedia, highlightedMediaId, relinkFromProjectFile],
	);

	return (
		<>
			<input
				ref={fileInputRef}
				type="file"
				multiple
				accept="video/*,audio/*,image/*,.glb,.gltf,.vrm,.json,.lottie"
				onChange={(e) => handleFileImport(e.target.files)}
				className="hidden"
			/>

			<Section
				title={t("mediaLibrary")}
				sectionId="media-library"
				defaultOpen={true}
				badge={
					isImporting ? (
						<RefreshCw size={11} className="animate-spin text-primary" />
					) : null
				}
			>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: file drop zone; the "Add media" / empty-library upload buttons inside open the file picker from the keyboard */}
				<div
					className={`relative space-y-3 ${isDragOver ? "bg-primary/5 rounded-lg" : ""}`}
					onDrop={handleDrop}
					onDragOver={(e) => {
						e.preventDefault();
						setIsDragOver(true);
					}}
					onDragLeave={() => setIsDragOver(false)}
				>
					{isImporting && importProgress && (
						<p className="text-9px text-text-muted">{importProgress}</p>
					)}

					<div className="flex items-center gap-2">
						<div className="relative flex-1">
							<Search
								size={13}
								className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted z-10"
							/>
							<Input
								type="text"
								value={searchQuery}
								onChange={(e) => setSearchQuery(e.target.value)}
								placeholder={t("searchPlaceholder")}
								aria-label={t("searchPlaceholder")}
								title={t("searchTitle")}
								className="pl-8 text-11px bg-background-tertiary border-border text-text-primary h-8"
							/>
						</div>
						<div className="flex items-center bg-background-tertiary border border-border rounded-lg p-0.5">
							{[
								{
									mode: "large" as const,
									icon: LayoutGrid,
									title: t("largeIcons"),
								},
								{ mode: "small" as const, icon: Grid2x2, title: t("smallIcons") },
								{ mode: "list" as const, icon: List, title: t("listView") },
							].map(({ mode, icon: ViewIcon, title }) => (
								<button
									key={mode}
									type="button"
									onClick={() => setMediaViewMode(mode)}
									title={title}
									aria-label={title}
									aria-pressed={mediaViewMode === mode}
									className={`w-6 h-6 flex items-center justify-center rounded transition-colors ${
										mediaViewMode === mode
											? "bg-background-elevated text-text-primary"
											: "text-text-muted hover:text-text-secondary"
									}`}
								>
									<ViewIcon size={12} />
								</button>
							))}
						</div>
					</div>

					{missingAssetsCount > 0 && (
						<div className="space-y-1.5">
							<button
								type="button"
								onClick={() => setShowOnlyMissing(!showOnlyMissing)}
								className={`w-full px-2.5 py-1.5 rounded-lg border text-10px font-medium transition-all flex items-center justify-between ${
									showOnlyMissing
										? "bg-yellow-9/10 border-yellow-8 text-yellow-11"
										: "bg-background-tertiary border-border text-text-secondary hover:border-yellow-8/50"
								}`}
							>
								<span className="flex items-center gap-1.5">
									<AlertTriangle size={12} />
									{t("showOnlyMissing")}
								</span>
								<span className="px-1.5 py-0.5 rounded-full bg-yellow-9 text-black text-9px font-bold">
									{missingAssetsCount}
								</span>
							</button>
							<button
								type="button"
								onClick={openCloudRelink}
								className="w-full px-2.5 py-1.5 rounded-lg border border-yellow-8/40 bg-yellow-9/5 text-yellow-11 text-10px font-medium transition-all hover:bg-yellow-10/15 flex items-center gap-1.5"
							>
								<RefreshCw size={12} />
								{t("relinkFromCloud")}
							</button>
							<p className="text-9px text-text-muted px-0.5 leading-snug">
								{t("relinkHint")}
							</p>
						</div>
					)}

					{mediaEmptyState === "no-match" || mediaEmptyState === "no-missing" ? (
						<div
							data-media-search-empty={mediaEmptyState}
							className="w-full px-3 py-4 rounded-lg border border-border bg-background-tertiary text-center space-y-1.5"
						>
							<p className="text-11px text-text-secondary break-words">
								{mediaEmptyState === "no-match"
									? t("noMatch", { query: trimmedSearch })
									: t("noMissing")}
							</p>
							{mediaEmptyState === "no-match" ? (
								<p className="text-10px text-text-muted leading-snug">
									{t("searchScopeNote")}
								</p>
							) : null}
							<button
								type="button"
								onClick={() =>
									mediaEmptyState === "no-match"
										? setSearchQuery("")
										: setShowOnlyMissing(false)
								}
								className="text-10px font-medium text-primary hover:underline"
							>
								{mediaEmptyState === "no-match" ? t("clearSearch") : t("showAllFiles")}
							</button>
						</div>
					) : mediaEmptyState === "empty-library" ? (
						<button
							type="button"
							onClick={triggerFileInput}
							className="w-full py-6 rounded-lg border-2 border-dashed border-border hover:border-primary/50 transition-all flex flex-col items-center gap-2"
						>
							<Upload size={18} className="text-text-muted" />
							<span className="text-10px text-text-muted">
								{t("dropOrClick")}
							</span>
						</button>
					) : (
						<div
							className={
								mediaViewMode === "list"
									? "flex flex-col gap-1.5"
									: mediaViewMode === "small"
										? "grid grid-cols-3 gap-2"
										: "grid grid-cols-2 gap-2"
							}
						>
							{filteredItems.map((item) => (
								<MediaThumbnail
									key={item.id}
									item={item}
									isSelected={highlightedMediaId === item.id}
									viewMode={mediaViewMode}
									onSelect={() => setHighlightedMediaId(item.id)}
									onDelete={() => handleDeleteItem(item.id)}
									onReplace={() => handleReplaceAsset(item.id)}
									onDragStart={(e) => handleItemDragStart(e, item)}
									onAddToTimeline={() => handleAddToTimeline(item)}
									onDownload={
										item.blob && !item.isPending && !item.generationError
											? () => void saveBlobToComputer(item.blob as Blob, item.name, { ask: true })
											: undefined
									}
									onLocalMotion={
										item.type === "image" &&
										!item.isPending &&
										!item.generationError
											? () =>
													useGenerateVideoStore
														.getState()
														.open({ mode: "local", localStillMediaId: item.id })
											: undefined
									}
									onLocalTalk={
										item.type === "image" && !item.isPending
											? () => void addTalkingPortraitFrom(item.id)
											: undefined
									}
									onSwap={
										selectedClipInfo &&
										isSwapCompatible(item.type) &&
										item.id !== selectedClipInfo.mediaId
											? () => swapClipMedia(selectedClipInfo.clipId, item.id)
											: undefined
									}
								/>
							))}
							<button
								type="button"
								onClick={triggerFileInput}
								className={`border-2 border-dashed border-border hover:border-text-secondary rounded-lg flex items-center justify-center gap-1.5 transition-all group ${
									mediaViewMode === "list" ? "px-2 py-2" : "aspect-video"
								}`}
							>
								<Upload
									size={14}
									className="text-text-muted group-hover:text-text-secondary transition-colors"
								/>
								<span className="text-10px text-text-muted group-hover:text-text-secondary">
									{t("addMedia")}
								</span>
							</button>
						</div>
					)}

					<GenerateImageButton />

					{isDragOver && (
						<div className="absolute inset-0 border-2 border-dashed border-primary rounded-xl flex items-center justify-center bg-primary/5 pointer-events-none z-50 backdrop-blur-sm">
							<span className="text-primary text-1 font-bold bg-background-secondary px-3 py-1.5 rounded-full shadow-lg">
								{t("dropToImport")}
							</span>
						</div>
					)}
				</div>
			</Section>

			<Section
				title={t("motionGraphics")}
				sectionId="graphics-library"
				defaultOpen={false}
			>
				<GraphicsLibraryPanel />
			</Section>

			<Section title={t("record")} sectionId="record">
				<MediaRecordPanel
					onOpenScreenRecorder={() => setIsScreenRecorderOpen(true)}
				/>
			</Section>

			{/* The Claude artifact reaches no cloud: its only source is this computer. */}
			{!isClaudeArtifact() && (
				<Section title={t("cloudSources")} sectionId="cloud-sources">
					<div className="space-y-3">
						<CloudSourcesSection
							searchQuery={searchQuery}
							onImportUrl={handleImportCloudUrl}
						/>
						<StorageDestinationChips />
					</div>
				</Section>
			)}

			{hasLibrary && (
				<Section title={t("myLibrary")} sectionId="project-folders">
					<div className="flex items-center gap-0.5 mb-2 flex-wrap">
						{breadcrumb.map((crumb, i) => (
							<React.Fragment key={crumb.id ?? "root"}>
								{i > 0 && (
									<ChevronRight size={10} className="text-text-muted mx-0.5" />
								)}
								<button
									type="button"
									onClick={() => navigateToFolder(crumb.id)}
									className={`text-10px px-1.5 py-0.5 rounded transition-colors ${
										i === breadcrumb.length - 1
											? "text-text-primary font-medium bg-background-tertiary"
											: "text-text-muted hover:text-text-secondary"
									}`}
								>
									{crumb.name}
								</button>
							</React.Fragment>
						))}
						<button
							type="button"
							onClick={() => {
								setIsNewFolderMode(true);
								setNewFolderName("");
							}}
							className="ml-auto p-1 text-text-muted hover:text-text-secondary transition-colors"
							title={t("newFolder")}
						>
							<FolderPlus size={12} />
						</button>
					</div>

					{isNewFolderMode && (
						<div className="flex items-center gap-1.5 mb-2">
							<Input
								type="text"
								value={newFolderName}
								onChange={(e) => setNewFolderName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && newFolderName.trim()) {
										createFolder(newFolderName.trim());
										setIsNewFolderMode(false);
										setNewFolderName("");
									} else if (e.key === "Escape") {
										setIsNewFolderMode(false);
									}
								}}
								placeholder={t("folderNamePlaceholder")}
								className="flex-1 text-10px h-7 bg-background-tertiary border-border"
							/>
							<button
								type="button"
								onClick={() => {
									if (newFolderName.trim()) {
										createFolder(newFolderName.trim());
										setIsNewFolderMode(false);
										setNewFolderName("");
									}
								}}
								className="px-2 py-1 bg-primary text-primary-foreground rounded text-10px font-medium"
							>
								{t("create")}
							</button>
						</div>
					)}

					<div
						className={
							mediaViewMode === "list"
								? "flex flex-col gap-1"
								: "grid grid-cols-2 gap-2"
						}
					>
						{currentFolders.map((folder) => (
							<button
								key={folder.id}
								type="button"
								onClick={() => navigateToFolder(folder.id)}
								className={`flex items-center gap-2 rounded-lg border border-border bg-background-tertiary hover:bg-background-elevated transition-all ${
									mediaViewMode === "list"
										? "px-2 py-1.5"
										: "p-3 flex-col aspect-[4/3] justify-center"
								}`}
							>
								<FolderOpen
									size={mediaViewMode === "list" ? 14 : 22}
									className="text-amber-11 shrink-0"
								/>
								<span
									className={`text-text-primary font-medium truncate ${
										mediaViewMode === "list" ? "text-11px" : "text-10px"
									}`}
								>
									{folder.name}
								</span>
							</button>
						))}

						{isLoadingMedia && (
							<div className="col-span-full flex items-center justify-center py-6 gap-2">
								<RefreshCw size={12} className="animate-spin text-text-muted" />
								<span className="text-10px text-text-muted">
									{t("loadingMedia")}
								</span>
							</div>
						)}

						{!isLoadingMedia &&
							projectMedia.map((item) => {
								const SourceIcon =
									item.source === "supabase"
										? HardDrive
										: ExternalLink;
								const sourceLabel =
									item.source === "ghl"
										? "GHL"
										: item.source === "supabase"
											? "CRA"
											: "URL";
								const sourceColor =
									item.source === "ghl"
										? "text-orange-11"
										: item.source === "supabase"
											? "text-green-11"
											: "text-gray-11";

								const TypeIcon =
									item.media_type === "video"
										? Film
										: item.media_type === "audio"
											? Music
											: ImageIcon;

								const move = canMoveProjectMedia ? (
									<MoveSourceFileButton
										fileId={item.id}
										fileName={item.name}
										currentFolderId={item.folder_id}
										allowRoot
										folders={folders.map((folder) => ({
											id: folder.id,
											name: folder.name,
										}))}
										onMove={(folderId) => moveMedia(item.id, folderId || null)}
									/>
								) : null;

								if (mediaViewMode === "list") {
									return (
										<div
											key={item.id}
											className="flex items-center gap-1 rounded-lg hover:bg-background-elevated transition-colors"
										>
											<button
												type="button"
												onClick={() => importProjectMediaItem(item)}
												className="flex items-center gap-2 px-2 py-1.5 text-left flex-1 min-w-0"
											>
												<div className="w-8 h-6 rounded bg-background-tertiary flex items-center justify-center shrink-0 relative">
													<TypeIcon size={12} className="text-text-muted" />
													<div
														className={`absolute -top-0.5 -right-0.5 ${sourceColor}`}
													>
														<SourceIcon size={7} />
													</div>
												</div>
												<span className="text-10px text-text-primary truncate flex-1">
													{item.name}
												</span>
												<span
													className={`text-8px font-medium ${sourceColor}`}
												>
													{sourceLabel}
												</span>
											</button>
											{move}
										</div>
									);
								}

								return (
									<div
										key={item.id}
										className="relative flex flex-col rounded-lg border border-border bg-background-tertiary hover:bg-background-elevated transition-all overflow-hidden"
									>
										<button
											type="button"
											onClick={() => importProjectMediaItem(item)}
											className="flex flex-col text-left"
										>
											<div className="aspect-video flex items-center justify-center relative bg-background">
												{item.thumbnail_url ? (
													<img
														src={item.thumbnail_url}
														alt={item.name}
														className="w-full h-full object-cover"
													/>
												) : (
													<TypeIcon size={20} className="text-text-muted/50" />
												)}
												<div
													className={`absolute top-1 right-1 flex items-center gap-0.5 px-1 py-0.5 rounded bg-black/60 ${sourceColor}`}
												>
													<SourceIcon size={7} />
													<span className="text-7px font-bold">
														{sourceLabel}
													</span>
												</div>
											</div>
											<div className="px-2 py-1.5">
												<p className="text-10px text-text-primary truncate font-medium">
													{item.name}
												</p>
											</div>
										</button>
										{move ? (
											<div className="absolute top-1 left-1 rounded bg-black/60">
												{move}
											</div>
										) : null}
									</div>
								);
							})}

						{!isLoadingMedia &&
							projectMedia.length === 0 &&
							currentFolders.length === 0 && (
								<div className="col-span-full py-4 text-center">
									<p className="text-10px text-text-muted">
										{t("emptyFolder")}
									</p>
								</div>
							)}
					</div>
				</Section>
			)}

			{aspectRatioDialogData && (
				<AspectRatioMatchDialog
					isOpen={showAspectRatioDialog}
					videoWidth={aspectRatioDialogData.videoWidth}
					videoHeight={aspectRatioDialogData.videoHeight}
					currentWidth={project.settings.width}
					currentHeight={project.settings.height}
					onConfirm={handleConfirmAspectRatioMatch}
					onCancel={handleCancelAspectRatioMatch}
				/>
			)}

			<ScreenRecorder
				isOpen={isScreenRecorderOpen}
				onClose={() => setIsScreenRecorderOpen(false)}
				onRecordingComplete={handleScreenRecordingComplete}
			/>

			{relinkPickerFor && (
				<LibraryFilePicker
					title={t("relinkTitle", {
						name:
							mediaItems.find((item) => item.id === relinkPickerFor)?.name ??
							t("missingAsset"),
					})}
					accept={["video", "image", "audio"]}
					multiple={false}
					onClose={() => setRelinkPickerFor(null)}
					onPick={(files: LibraryPickedFile[]) => {
						const file = files[0];
						if (!file || !relinkPickerFor) return;
						return relinkFromUrl(
							relinkPickerFor,
							file.url,
							file.name,
							file.contentType,
						);
					}}
				/>
			)}
		</>
	);
};

export default ProjectAssetsSections;
