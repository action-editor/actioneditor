"use client";

import {
	Box as ModelIcon,
	Check,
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
	RefreshCw,
	Upload,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	BROWSE_MAX_PAGES,
	BROWSE_PAGE,
	fetchAllBrowsePages,
} from "@/lib/util/browse-all-pages";
import {
	createFolderInSource,
	SHARED_STORAGE_SOURCE_ID,
	type CloudSourceProvider,
	type SourceProvider,
	uploadToSource,
} from "../services/pipeline-source-upload";
import {
	EDITOR_PICKER_OVERLAY_CLASS,
	EditorModalPortal,
} from "./editor-modal-portal";
import {
	folderPickActionLabel,
	type LibraryFileKind,
	libraryFileKind,
	libraryItemDisplayName,
	libraryLocalAccept,
	matchesLibraryAccept,
	mergeUploadedBrowseItems,
	shownFileName,
	type UploadedBrowseHint,
} from "./library-file-kind";
import type { LibraryFolderPick } from "./library-folder-pick";
import { MoveSourceFileButton } from "./MoveSourceFileButton";
import {
	canPreviewSourceFile,
	openSourcePreview,
	SourceFilePreviewDialog,
	type SourcePreviewFile,
	type SourcePreviewSession,
} from "./SourceFilePreviewDialog";
import {
	SourceSearchField,
	type SourceSearchHit,
	useSourceSearch,
} from "./SourceSearch";

export type { LibraryFolderPick };
export {
	defaultLibraryFolderPick,
	formatLibraryFolderLabel,
	libraryFolderNeedsCopy,
} from "./library-folder-pick";

export type { LibraryFileKind };

export type LibraryPickedFile = {
	url: string;
	name: string;
	contentType?: string;
	fileId?: string;
	/** Source the file was browsed from, so a clip job can name it. */
	provider?: string;
	sourceId?: string;
};

type SourceKind = "shared" | "ghl";

type PickerSource = {
	kind: SourceKind;
	id: string;
	name: string;
};

type BrowseItem = {
	id: string;
	type: "file" | "folder";
	name: string;
	url?: string | null;
	contentType?: string;
	size?: number;
	kind: LibraryFileKind | null;
	/** Set on federated search hits so persist can use the file's own source. */
	persistSource?: PickerSource;
	/** Unique across sources; defaults to `id` when browsing one folder. */
	selectKey?: string;
};

/**
 * A failure the picker words itself: helpers outside the component throw the
 * message key, and the component translates it at display.
 */
class PickerError extends Error {
	constructor(
		readonly key: "noDownloadUrl",
		readonly fileName: string = "",
	) {
		super(key);
	}
}

const FOLDER_FILE_CAP = BROWSE_PAGE * BROWSE_MAX_PAGES;
const FOLDER_WALK_CAP = 30;

function formatSize(bytes?: number): string {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024)
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function kindIcon(kind: LibraryFileKind | null) {
	switch (kind) {
		case "video":
			return Film;
		case "audio":
			return Music;
		case "image":
			return ImageIcon;
		case "model":
			return ModelIcon;
		case "document":
			return FileText;
		default:
			return FileText;
	}
}

function LibraryFileThumb({ item }: { item: BrowseItem }) {
	const [failed, setFailed] = useState(false);
	const Icon = kindIcon(item.kind);
	const url = item.url?.trim();
	const fallback = (
		<span className="w-10 h-10 rounded bg-background-secondary flex items-center justify-center shrink-0">
			<Icon size={14} className="text-text-muted" />
		</span>
	);
	if (!url || failed) return fallback;
	if (item.kind === "image") {
		return (
			// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError swaps in the icon fallback when the thumbnail fails to load; not a user interaction
			<img
				src={url}
				alt=""
				className="w-10 h-10 rounded object-cover shrink-0 bg-background-secondary"
				onError={() => setFailed(true)}
			/>
		);
	}
	if (item.kind === "video") {
		return (
			<video
				src={url}
				muted
				playsInline
				preload="metadata"
				className="w-10 h-10 rounded object-cover shrink-0 bg-background-secondary"
				onError={() => setFailed(true)}
			/>
		);
	}
	return fallback;
}

function providerForPicker(kind: SourceKind): CloudSourceProvider {
	if (kind === "shared") return "SharedStorage";
	return "HighLevel";
}

function writeSourceId(src: PickerSource): string {
	if (src.kind === "shared") return SHARED_STORAGE_SOURCE_ID;
	return src.id;
}

function mapRawItems(raw: Array<Record<string, unknown>>): BrowseItem[] {
	return raw
		.map((it) => {
			const type =
				it.type === "folder" ? ("folder" as const) : ("file" as const);
			const url = it.url ? String(it.url) : null;
			const contentType = it.contentType ? String(it.contentType) : undefined;
			const name = libraryItemDisplayName({
				name: it.name ? String(it.name) : undefined,
				title: it.title ? String(it.title) : undefined,
				url,
				extension: it.extension ? String(it.extension) : undefined,
			});
			const kind =
				type === "folder" ? null : libraryFileKind(name, contentType, url);
			return {
				id: String(it.id || ""),
				type,
				name,
				url,
				contentType,
				size: typeof it.size === "number" ? it.size : undefined,
				kind,
			};
		})
		.filter((it) => it.id);
}

async function listFolder(
	src: PickerSource,
	folderId: string,
	// Ask HighLevel now. A folder is otherwise answered from the server's own
	// index of it for a few minutes (integrations/highlevel/folder-index.ts).
	fresh = false,
): Promise<BrowseItem[]> {
	const { items } = await fetchAllBrowsePages((offset, limit) => {
		const qs = new URLSearchParams({
			limit: String(limit),
			offset: String(offset),
		});
		// Only the first page asks again; the rest read what it saved.
		if (fresh && offset === 0 && (src.kind === "shared" || src.kind === "ghl")) qs.set("refresh", "1");
		if (src.kind === "shared") {
			if (folderId) qs.set("parent_id", folderId);
			return `/api/ghl/media/browse-shared?${qs}`;
		}
		qs.set("location_id", src.id);
		if (folderId) qs.set("parent_id", folderId);
		return `/api/ghl/media/browse?${qs}`;
	});
	return mapRawItems(items);
}

async function persistPicked(
	src: PickerSource,
	item: BrowseItem,
): Promise<LibraryPickedFile> {
	if (!item.url) throw new PickerError("noDownloadUrl", item.name);
	return {
		url: item.url,
		name: item.name,
		contentType: item.contentType,
		fileId: item.id,
		provider: providerForPicker(src.kind),
		sourceId: writeSourceId(src),
	};
}

function pickerSourceFromHit(hit: SourceSearchHit): PickerSource {
	if (hit.provider === "HighLevel") {
		return { kind: "ghl", id: hit.sourceId, name: hit.accountName };
	}
	return { kind: "shared", id: hit.sourceId, name: hit.accountName };
}

function browseItemFromHit(hit: SourceSearchHit): BrowseItem {
	return {
		id: hit.item.id,
		type: "file",
		name: hit.item.name,
		url: hit.item.url,
		contentType: hit.item.contentType,
		size: hit.item.size,
		kind: libraryFileKind(hit.item.name, hit.item.contentType, hit.item.url),
		persistSource: pickerSourceFromHit(hit),
		selectKey: hit.key,
	};
}

function itemKey(item: BrowseItem): string {
	return item.selectKey ?? item.id;
}

async function collectFolderFiles(
	src: PickerSource,
	folderId: string,
	accept: LibraryFileKind[],
): Promise<{ files: BrowseItem[]; truncated: boolean }> {
	const queue = [folderId];
	const visited = new Set<string>();
	const files: BrowseItem[] = [];
	let truncated = false;
	let folders = 0;

	while (queue.length > 0) {
		const id = queue.shift() as string;
		if (visited.has(id)) continue;
		visited.add(id);
		if (folders >= FOLDER_WALK_CAP) {
			truncated = true;
			break;
		}
		folders++;
		const items = await listFolder(src, id);
		for (const it of items) {
			if (it.id === id) continue;
			if (it.type === "folder") {
				if (!visited.has(it.id)) queue.push(it.id);
				continue;
			}
			if (!matchesLibraryAccept(it.kind, accept)) continue;
			if (files.length >= FOLDER_FILE_CAP) {
				truncated = true;
				break;
			}
			files.push(it);
		}
		if (truncated) break;
	}

	return { files, truncated };
}

export function LibraryFilePicker({
	title,
	accept,
	multiple = true,
	mode = "files",
	onClose,
	onPick,
	onPickFolder,
	folderConfirmLabel,
	alreadyPicked = [],
	onRemove,
	embedded = false,
}: {
	title: string;
	accept: LibraryFileKind[];
	multiple?: boolean;
	/** `folder` = pick the place you are in (My Files / HighLevel). */
	mode?: "files" | "folder";
	onClose: () => void;
	onPick?: (files: LibraryPickedFile[]) => void | Promise<void>;
	onPickFolder?: (folder: LibraryFolderPick) => void;
	folderConfirmLabel?: string;
	alreadyPicked?: string[];
	onRemove?: (url: string) => void;
	/**
	 * Render in place instead of a second overlay. Needed inside a Dialog
	 * (Voices): Radix sets `pointer-events: none` on `body`, so a portaled
	 * picker paints on top and cannot be clicked or closed.
	 */
	embedded?: boolean;
}) {
	const t = useTranslations("editorPanelsA.libraryFilePicker");
	const errorText = (e: unknown, fallback: string) =>
		e instanceof PickerError
			? t(e.key, { name: e.fileName })
			: e instanceof Error
				? e.message
				: fallback;
	// Built-in sources carry English names from lib; name them here.
	const sourceLabel = (src: PickerSource) =>
		src.kind === "shared" ? t("myFiles") : src.name;
	const folderMode = mode === "folder";
	const [sources, setSources] = useState<PickerSource[]>([]);
	const [accountsLoading, setAccountsLoading] = useState(true);
	const [active, setActive] = useState<PickerSource | null>(null);
	const [stack, setStack] = useState<Array<{ id: string; name: string }>>([]);
	const [items, setItems] = useState<BrowseItem[]>([]);
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [selected, setSelected] = useState<Record<string, BrowseItem>>({});
	const [searchQuery, setSearchQuery] = useState("");
	const search = useSourceSearch(searchQuery, {
		kinds: "media",
		transcripts: accept.includes("video") || accept.includes("audio"),
		// A file found only inside has no picker source to persist from.
		moments: false,
	});
	const searchHits = useMemo(() => {
		if (!search.active || folderMode) return [];
		return search.hits
			.map(browseItemFromHit)
			.filter((it) => matchesLibraryAccept(it.kind, accept));
	}, [search.active, search.hits, accept, folderMode]);
	const [confirming, setConfirming] = useState(false);
	const [preview, setPreview] = useState<SourcePreviewSession | null>(null);
	const [uploading, setUploading] = useState(false);
	const [creatingFolder, setCreatingFolder] = useState(false);
	const [newFolderName, setNewFolderName] = useState("");
	const [savingFolder, setSavingFolder] = useState(false);
	const uploadInputRef = useRef<HTMLInputElement | null>(null);

	const currentFolderId = stack.length ? stack[stack.length - 1].id : "";
	const alreadyKey = alreadyPicked.filter(Boolean).join("\0");
	const alreadySet = useMemo(
		() => new Set(alreadyKey ? alreadyKey.split("\0") : []),
		[alreadyKey],
	);
	const skippedAlready = useRef<Set<string>>(new Set());

	// Escape closes the overlay picker, the keyboard twin of a click on its
	// backdrop. Not while the file preview or the new-folder field has it.
	useEffect(() => {
		if (embedded || preview || creatingFolder) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.defaultPrevented) onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [embedded, preview, creatingFolder, onClose]);

	useEffect(() => {
		if (alreadySet.size === 0) return;
		setSelected((prev) => {
			const next = { ...prev };
			let changed = false;
			for (const it of items) {
				if (
					it.type === "file" &&
					it.url &&
					alreadySet.has(it.url) &&
					!skippedAlready.current.has(it.url) &&
					!next[it.id]
				) {
					next[it.id] = it;
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [items, alreadySet]);

	useEffect(() => {
		let cancelled = false;
		setAccountsLoading(true);
		void (async () => {
			// Included Storage (this install's Supabase) is no longer offered.
			const next: PickerSource[] = [{ kind: "shared", id: "__shared_storage__", name: "My Files" }];
			try {
				const ghlRes = await fetch("/api/ghl/locations/mine", { credentials: "include" });
				const ghl = (await ghlRes.json().catch(() => ({}))) as {
					locations?: Array<{ location_id: string; location_name: string }>;
				};
				for (const loc of ghl.locations ?? []) {
					next.push({
						kind: "ghl",
						id: loc.location_id,
						name: loc.location_name,
					});
				}
			} catch {
				/* My Files still works */
			}
			if (cancelled) return;
			setSources(next);
			setAccountsLoading(false);
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const browseTo = useCallback(async (src: PickerSource, folderId: string, fresh = false) => {
		setBrowsing(true);
		setError(null);
		try {
			const listed = await listFolder(src, folderId, fresh);
			setItems(listed);
			return listed;
		} catch (e) {
			setItems([]);
			setError(e instanceof Error ? e.message : t("browseFailed"));
			return [];
		} finally {
			setBrowsing(false);
		}
	}, [t]);

	const uploadIntoFolder = async (fileList: FileList | null) => {
		if (!active || !fileList?.length) return;
		setUploading(true);
		setError(null);
		try {
			const files = [...fileList];
			const uploaded: UploadedBrowseHint[] = [];
			for (const file of files) {
				const kind = libraryFileKind(file.name, file.type);
				if (!matchesLibraryAccept(kind, accept)) {
					throw new Error(
						t("notMatchingUpload", { name: file.name, accept: acceptLabel }),
					);
				}
				const up = await uploadToSource({
					provider: providerForPicker(active.kind),
					sourceId: writeSourceId(active),
					parentFolderId: currentFolderId,
					file,
				});
				uploaded.push({
					fileId: up.fileId,
					name: up.name || file.name,
					url: up.url,
					contentType: up.contentType || file.type || undefined,
					kind,
				});
			}
			const listed = await browseTo(active, currentFolderId, true);
			const shown = mergeUploadedBrowseItems(listed, uploaded);
			setItems(shown);
			const first = uploaded[0];
			if (!multiple && first) {
				const hit = shown.find(
					(it) =>
						it.type === "file" &&
						((first.fileId && it.id === first.fileId) ||
							(first.url && it.url === first.url) ||
							it.name === first.name),
				);
				if (hit) setSelected({ [hit.id]: hit });
			}
		} catch (e) {
			setError(errorText(e, t("uploadFailed")));
		} finally {
			setUploading(false);
		}
	};

	const confirmCreateFolder = async () => {
		if (!active) return;
		const name = newFolderName.trim();
		if (!name) return;
		setSavingFolder(true);
		setError(null);
		try {
			await createFolderInSource({
				provider: providerForPicker(active.kind),
				sourceId: writeSourceId(active),
				parentFolderId: currentFolderId,
				name,
			});
			setNewFolderName("");
			setCreatingFolder(false);
			await browseTo(active, currentFolderId, true);
		} catch (e) {
			setError(errorText(e, t("createFolderFailed")));
		} finally {
			setSavingFolder(false);
		}
	};

	useEffect(() => {
		if (accountsLoading || active || sources.length === 0) return;
		const first = sources[0];
		setActive(first);
		setStack([{ id: "", name: first.name }]);
		void browseTo(first, "");
	}, [accountsLoading, active, sources, browseTo]);

	const openSource = (src: PickerSource) => {
		setActive(src);
		setSelected({});
		setStack([{ id: "", name: src.name }]);
		void browseTo(src, "");
	};

	const enterFolder = (folder: BrowseItem) => {
		if (!active) return;
		setStack((prev) => [...prev, { id: folder.id, name: folder.name }]);
		void browseTo(active, folder.id);
	};

	const goCrumb = (index: number) => {
		if (!active) return;
		const next = stack.slice(0, index + 1);
		setStack(next);
		void browseTo(active, next[next.length - 1].id);
	};

	const visible = useMemo(() => {
		const folders = items.filter((it) => it.type === "folder");
		const files = folderMode
			? items.filter((it) => it.type === "file")
			: items.filter(
					(it) => it.type === "file" && matchesLibraryAccept(it.kind, accept),
				);
		return [...folders, ...files];
	}, [items, accept, folderMode]);

	const confirmCurrentFolder = () => {
		if (!active || !onPickFolder) return;
		const crumb = stack[stack.length - 1];
		onPickFolder({
			provider: providerForPicker(active.kind),
			sourceId: writeSourceId(active),
			folderId: currentFolderId,
			folderName: crumb?.name ?? active.name,
			sourceName: active.name,
		});
		onClose();
	};

	const toggleFile = (item: BrowseItem) => {
		if (item.type !== "file") return;
		const key = itemKey(item);
		if (!multiple) {
			setSelected((prev) => {
				if (prev[key]) {
					if (item.url) skippedAlready.current.add(item.url);
					return {};
				}
				if (item.url) skippedAlready.current.delete(item.url);
				return { [key]: item };
			});
			return;
		}
		setSelected((prev) => {
			const next = { ...prev };
			if (next[key]) {
				delete next[key];
				if (item.url) skippedAlready.current.add(item.url);
			} else {
				next[key] = item;
				if (item.url) skippedAlready.current.delete(item.url);
			}
			return next;
		});
	};

	const applyRemovals = (keptIds: Set<string>) => {
		if (!onRemove) return;
		for (const it of items) {
			if (
				it.type === "file" &&
				it.url &&
				alreadySet.has(it.url) &&
				!keptIds.has(it.id)
			) {
				onRemove(it.url);
			}
		}
	};

	const confirmItems = async (toAdd: BrowseItem[]) => {
		setConfirming(true);
		setError(null);
		try {
			const picked: LibraryPickedFile[] = [];
			let lastError = "";
			for (const item of toAdd) {
				if (item.url && alreadySet.has(item.url)) continue;
				const src = item.persistSource ?? active;
				if (!src) {
					lastError = t("noSourceForFile");
					continue;
				}
				try {
					picked.push(await persistPicked(src, item));
				} catch (e) {
					lastError = errorText(e, t("addFileFailed"));
				}
			}
			const fresh = picked.filter((f) => f.url && !alreadySet.has(f.url));
			applyRemovals(new Set(toAdd.map((it) => it.id)));
			if (fresh.length === 0 && toAdd.length === 0 && !onRemove) {
				throw new Error(lastError || t("addFilesFailed"));
			}
			if (fresh.length === 0 && lastError && toAdd.length > 0) {
				throw new Error(lastError);
			}
			if (fresh.length > 0 && onPick) {
				await onPick(multiple ? fresh : fresh.slice(0, 1));
			}
			onClose();
		} catch (e) {
			setError(errorText(e, t("addFilesFailed")));
		} finally {
			setConfirming(false);
		}
	};

	const useFolder = async (folderId: string) => {
		if (!active) return;
		setConfirming(true);
		setError(null);
		try {
			const { files, truncated } = await collectFolderFiles(
				active,
				folderId,
				accept,
			);
			if (files.length === 0) {
				setError(t("folderNoMatching"));
				return;
			}
			if (!multiple && files.length > 1) {
				setSelected(Object.fromEntries(files.map((f) => [f.id, f])));
				setError(t("folderMoreThanOne"));
				return;
			}
			if (truncated) {
				setError(t("addingFirstN", { count: files.length }));
			}
			await confirmItems(files);
		} catch (e) {
			setError(errorText(e, t("readFolderFailed")));
		} finally {
			setConfirming(false);
		}
	};

	const selectedList = Object.values(selected);
	const pendingRemovals = onRemove
		? items.filter(
				(it) =>
					it.type === "file" &&
					it.url &&
					alreadySet.has(it.url) &&
					!selected[itemKey(it)],
			)
		: [];
	const canConfirm = selectedList.length > 0 || pendingRemovals.length > 0;
	const acceptLabel = accept
		.map((k) => t(`acceptKind.${k}` as never))
		.join(t("listSeparator"));
	// folderPickActionLabel says whether there is a folder action; its wording
	// is shown through the matching key.
	const folderAction = folderMode
		? null
		: folderPickActionLabel(accept, multiple)
			? accept.length === 1 && accept[0] === "image"
				? t("addAllPhotos")
				: t("addAllMatching")
			: null;
	const busyMutating = browsing || confirming || uploading || savingFolder;

	const toPreview = (item: BrowseItem): SourcePreviewFile => {
		const src = item.persistSource ?? active;
		return {
			name: item.name,
			url: item.url ?? undefined,
			contentType: item.contentType,
			fileId: item.id,
			provider: src?.kind === "ghl" ? "HighLevel" : "SharedStorage",
			sourceId: src?.id,
		};
	};
	const listed = search.active && !folderMode ? searchHits : visible;
	const openListedPreview = (item: BrowseItem) => {
		setPreview(
			openSourcePreview(
				toPreview(item),
				listed.filter((it) => it.type === "file").map(toPreview),
			),
		);
	};

	// In place (inside a dialog), the picker takes focus when it opens: the
	// button that opened it is gone, and focus left on the page sends Escape to
	// the editor's shortcuts. Escape inside it then closes the picker only, and
	// a second Escape reaches the dialog around it. The listener is on window in
	// the capture phase so it runs before a Radix dialog's own Escape listener
	// (document, capture), which would otherwise close the whole window (Voices).
	const embeddedCardRef = useRef<HTMLDivElement | null>(null);
	const focusedEmbedded = useRef(false);
	const setEmbeddedCardRef = (el: HTMLDivElement | null) => {
		embeddedCardRef.current = el;
		if (!embedded || !el || focusedEmbedded.current) return;
		focusedEmbedded.current = true;
		el.focus({ preventScroll: true });
	};
	const embeddedEscape = useRef<(e: KeyboardEvent) => boolean>(() => false);
	embeddedEscape.current = (e) => {
		// One layer at a time: the file preview, then the new-folder field,
		// then typed search text, then the picker itself.
		// Closing the preview or the folder field removes what has focus, which
		// would drop focus to the page (and the next Escape to the editor's
		// shortcuts): the picker takes it back first.
		if (preview) {
			embeddedCardRef.current?.focus({ preventScroll: true });
			setPreview(null);
			return true;
		}
		if (creatingFolder) {
			embeddedCardRef.current?.focus({ preventScroll: true });
			setCreatingFolder(false);
			setNewFolderName("");
			return true;
		}
		if (searchQuery && e.target instanceof HTMLInputElement) {
			setSearchQuery("");
			return true;
		}
		onClose();
		return true;
	};
	useEffect(() => {
		if (!embedded) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			const card = embeddedCardRef.current;
			if (!card || !(e.target instanceof Node) || !card.contains(e.target)) return;
			if (!embeddedEscape.current(e)) return;
			e.preventDefault();
			e.stopPropagation();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [embedded]);

	const card = (
		<div
			ref={embedded ? setEmbeddedCardRef : undefined}
			tabIndex={embedded ? -1 : undefined}
			className={
				embedded
					? "flex flex-col max-h-[32rem] rounded-xl border border-border bg-background overflow-hidden outline-none"
					: "relative z-10 w-full max-w-lg max-h-[88vh] flex flex-col rounded-xl border border-border bg-background shadow-xl"
			}
		>
			<div className="flex items-start justify-between gap-2 px-4 pt-3 pb-2">
				<div>
					<h3 className="text-2 font-semibold text-text-primary">{title}</h3>
					<p className="text-10px text-text-muted mt-0.5">
						{folderMode
							? t("folderModeHelp")
							: `${t("filesHelp", { accept: acceptLabel })}${
									folderAction
										? ` ${t("folderActionHelp", { action: folderAction })}`
										: ""
								}`}
					</p>
				</div>
				<button
					type="button"
					onClick={onClose}
					className="p-1 text-text-muted"
					aria-label={t("close")}
					title={t("close")}
				>
					<X size={16} />
				</button>
			</div>

			{folderMode ? null : (
				<div className="px-4 pb-2">
					<SourceSearchField
						query={searchQuery}
						onQueryChange={setSearchQuery}
						searching={search.loading}
						placeholder={t("searchFiles")}
					/>
				</div>
			)}

			{search.active && !folderMode ? null : (
				<>
					<div className="flex flex-wrap gap-1 px-4 pb-2">
						{accountsLoading ? (
							<span className="text-10px text-text-muted flex items-center gap-1">
								<Loader2 size={10} className="animate-spin" /> {t("loadingSources")}
							</span>
						) : (
							sources.map((src) => {
								const on = active?.id === src.id && active.kind === src.kind;
								const Icon = src.kind === "ghl" ? Cloud : HardDrive;
								return (
									<button
										key={`${src.kind}:${src.id}`}
										type="button"
										onClick={() => openSource(src)}
										className={`inline-flex items-center gap-1 text-10px px-2 py-1 rounded-lg border ${
											on
												? "border-primary bg-primary/10 text-text-primary"
												: "border-border text-text-secondary"
										}`}
									>
										<Icon size={10} />
										{sourceLabel(src)}
									</button>
								);
							})
						)}
					</div>

					{stack.length > 0 || active ? (
						<div className="flex items-center gap-0.5 px-4 pb-2 text-10px text-text-secondary overflow-x-auto">
							{active ? (
								<button
									type="button"
									onClick={() => void browseTo(active, currentFolderId, true)}
									disabled={browsing}
									title={t("refreshTitle")}
									className="order-last ml-auto inline-flex shrink-0 items-center gap-1 hover:text-text-primary disabled:opacity-50"
								>
									<RefreshCw size={10} className={browsing ? "animate-spin" : ""} />
									{t("refresh")}
								</button>
							) : null}
							{stack.map((crumb, i) => (
								<React.Fragment key={`${crumb.id}:${i}`}>
									{i > 0 ? (
										<ChevronRight
											size={10}
											className="shrink-0 text-text-muted"
										/>
									) : null}
									<button
										type="button"
										onClick={() => goCrumb(i)}
										className={
											i === stack.length - 1
												? "font-medium text-text-primary"
												: "hover:underline"
										}
									>
										{i === 0 && active
											? sourceLabel({ ...active, name: crumb.name })
											: crumb.name}
									</button>
								</React.Fragment>
							))}
						</div>
					) : null}

					{active ? (
						<div className="px-4 pb-2 space-y-1.5">
							<div className="flex items-center gap-1.5">
								{folderMode ? null : (
									<>
										<input
											ref={uploadInputRef}
											type="file"
											accept={libraryLocalAccept(accept)}
											multiple={multiple}
											className="sr-only"
											onChange={(e) => {
												void uploadIntoFolder(e.target.files);
												e.target.value = "";
											}}
										/>
										<button
											type="button"
											disabled={!active || busyMutating}
											onClick={() => uploadInputRef.current?.click()}
											className="inline-flex items-center gap-1 text-10px px-2 py-1 rounded-lg border border-border text-text-secondary disabled:opacity-50"
										>
											{uploading ? (
												<Loader2 size={11} className="animate-spin" />
											) : (
												<Upload size={11} />
											)}
											{t("uploadHere")}
										</button>
									</>
								)}
								<button
									type="button"
									disabled={!active || busyMutating || creatingFolder}
									onClick={() => setCreatingFolder(true)}
									className="inline-flex items-center gap-1 text-10px px-2 py-1 rounded-lg border border-border text-text-secondary disabled:opacity-50"
								>
									<FolderPlus size={11} />
									{t("newFolder")}
								</button>
							</div>
							{creatingFolder ? (
								<div className="flex items-center gap-1.5">
									<input
										autoFocus
										type="text"
										value={newFolderName}
										onChange={(e) => setNewFolderName(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") void confirmCreateFolder();
											if (e.key === "Escape") {
												setCreatingFolder(false);
												setNewFolderName("");
											}
										}}
										placeholder={t("folderNamePlaceholder")}
										className="flex-1 min-w-0 text-11px px-2 py-1 rounded-lg border border-border bg-background"
									/>
									<button
										type="button"
										disabled={savingFolder || !newFolderName.trim()}
										onClick={() => void confirmCreateFolder()}
										className="text-10px px-2 py-1 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
									>
										{savingFolder ? (
											<Loader2 size={11} className="animate-spin" />
										) : (
											t("create")
										)}
									</button>
									<button
										type="button"
										disabled={savingFolder}
										onClick={() => {
											setCreatingFolder(false);
											setNewFolderName("");
										}}
										className="text-10px px-2 py-1 rounded-lg border border-border"
									>
										{t("cancel")}
									</button>
								</div>
							) : null}
						</div>
					) : null}
				</>
			)}

			<div className="flex-1 min-h-ui-220 overflow-y-auto border-t border-border">
				{search.active && !folderMode ? (
					search.loading && searchHits.length === 0 ? (
						<p className="px-4 py-6 text-11px text-text-muted flex items-center gap-1">
							<Loader2 size={12} className="animate-spin" /> {t("searchingFiles")}
						</p>
					) : listed.length === 0 ? (
						<p className="px-4 py-6 text-11px text-text-muted">
							{search.error
								? search.error
								: t("nothingMatched", { accept: acceptLabel })}
						</p>
					) : (
						<ul className="divide-y divide-border">
							{listed.map((item) => {
								const checked = Boolean(selected[itemKey(item)]);
								return (
									<li
										key={itemKey(item)}
										className="flex items-center gap-2 px-3 py-1.5"
									>
										<button
											type="button"
											onClick={() => toggleFile(item)}
											onDoubleClick={() => void confirmItems([item])}
											className="shrink-0"
										>
											<span
												className={`w-3.5 h-3.5 rounded border flex items-center justify-center ${
													checked
														? "border-primary bg-primary text-primary-foreground"
														: "border-border"
												}`}
											>
												{checked ? <Check size={9} /> : null}
											</span>
										</button>
										{canPreviewSourceFile(toPreview(item)) ? (
											<button
												type="button"
												title={t("preview")}
												onClick={() => openListedPreview(item)}
												className="shrink-0"
											>
												<LibraryFileThumb item={item} />
											</button>
										) : (
											<LibraryFileThumb item={item} />
										)}
										<button
											type="button"
											onClick={() => toggleFile(item)}
											onDoubleClick={() => void confirmItems([item])}
											className="flex-1 min-w-0 flex items-center gap-2 text-left"
										>
											<span className="min-w-0 flex-1">
												<span className="text-11px text-text-primary truncate block" title={item.name}>
													{shownFileName(item.name)}
												</span>
												{item.persistSource ? (
													<span className="text-9px text-text-muted truncate block">
														{sourceLabel(item.persistSource)}
													</span>
												) : null}
											</span>
											{item.size ? (
												<span className="text-9px text-text-muted shrink-0">
													{formatSize(item.size)}
												</span>
											) : null}
										</button>
										{item.type !== "folder" ? (
											<MoveSourceFileButton
												provider={providerForPicker(
													(item.persistSource ?? active)?.kind ?? "shared",
												)}
												sourceId={writeSourceId(
													item.persistSource ??
														active ?? {
															kind: "shared",
															id: SHARED_STORAGE_SOURCE_ID,
															name: "My Files",
														},
												)}
												sourceName={(item.persistSource ?? active)?.name}
												fileId={item.id}
												fileName={item.name}
												onMoved={() => {
													if (active) void browseTo(active, currentFolderId, true);
												}}
											/>
										) : null}
									</li>
								);
							})}
						</ul>
					)
				) : browsing ? (
					<p className="px-4 py-6 text-11px text-text-muted flex items-center gap-1">
						<Loader2 size={12} className="animate-spin" /> {t("openingFolder")}
					</p>
				) : visible.length === 0 ? (
					<p className="px-4 py-6 text-11px text-text-muted">
						{folderMode
							? t("folderEmpty")
							: t("noMatchingInFolder", { accept: acceptLabel })}
					</p>
				) : (
					<ul className="divide-y divide-border">
						{visible.map((item) => {
							const checked = Boolean(selected[itemKey(item)]);
							return (
								<li
									key={item.id}
									className="flex items-center gap-2 px-3 py-1.5"
								>
									{item.type === "folder" ? (
										<>
											<button
												type="button"
												onClick={() => enterFolder(item)}
												className="flex-1 min-w-0 flex items-center gap-2 text-left"
											>
												<FolderOpen
													size={14}
													className="shrink-0 text-text-muted"
												/>
												<span className="text-11px text-text-primary truncate" title={item.name}>
													{shownFileName(item.name)}
												</span>
											</button>
											{folderAction ? (
												<button
													type="button"
													disabled={busyMutating}
													title={t("folderActionTitle", { action: folderAction })}
													onClick={() => void useFolder(item.id)}
													className="text-10px px-2 py-0.5 rounded border border-border text-text-secondary shrink-0"
												>
													{folderAction}
												</button>
											) : null}
										</>
									) : folderMode ? (
										<>
											{canPreviewSourceFile(toPreview(item)) ? (
												<button
													type="button"
													title={t("preview")}
													onClick={() => openListedPreview(item)}
													className="shrink-0"
												>
													<LibraryFileThumb item={item} />
												</button>
											) : (
												<LibraryFileThumb item={item} />
											)}
											<span className="flex-1 min-w-0 flex items-center gap-2">
												<span className="text-11px text-text-primary truncate" title={item.name}>
													{shownFileName(item.name)}
												</span>
												{item.size ? (
													<span className="text-9px text-text-muted shrink-0">
														{formatSize(item.size)}
													</span>
												) : null}
											</span>
											{active ? (
												<MoveSourceFileButton
													provider={providerForPicker(active.kind)}
													sourceId={writeSourceId(active)}
													sourceName={active.name}
													fileId={item.id}
													fileName={item.name}
													currentFolderId={currentFolderId}
													onMoved={() => void browseTo(active, currentFolderId, true)}
												/>
											) : null}
										</>
									) : (
										<>
											<button
												type="button"
												onClick={() => toggleFile(item)}
												onDoubleClick={() => void confirmItems([item])}
												className="shrink-0"
											>
												<span
													className={`w-3.5 h-3.5 rounded border flex items-center justify-center ${
														checked
															? "border-primary bg-primary text-primary-foreground"
															: "border-border"
													}`}
												>
													{checked ? <Check size={9} /> : null}
												</span>
											</button>
											{canPreviewSourceFile(toPreview(item)) ? (
												<button
													type="button"
													title={t("preview")}
													onClick={() => openListedPreview(item)}
													className="shrink-0"
												>
													<LibraryFileThumb item={item} />
												</button>
											) : (
												<LibraryFileThumb item={item} />
											)}
											<button
												type="button"
												onClick={() => toggleFile(item)}
												onDoubleClick={() => void confirmItems([item])}
												className="flex-1 min-w-0 flex items-center gap-2 text-left"
											>
												<span className="text-11px text-text-primary truncate" title={item.name}>
													{shownFileName(item.name)}
												</span>
												{item.size ? (
													<span className="text-9px text-text-muted shrink-0">
														{formatSize(item.size)}
													</span>
												) : null}
											</button>
											{canPreviewSourceFile(toPreview(item)) ? (
												<button
													type="button"
													title={t("preview")}
													onClick={() => openListedPreview(item)}
													className="p-1.5 rounded text-text-muted hover:text-primary shrink-0"
												>
													<Eye size={12} />
												</button>
											) : null}
											{active ? (
												<MoveSourceFileButton
													provider={providerForPicker(active.kind)}
													sourceId={writeSourceId(active)}
													sourceName={active.name}
													fileId={item.id}
													fileName={item.name}
													currentFolderId={currentFolderId}
													onMoved={() => void browseTo(active, currentFolderId, true)}
												/>
											) : null}
										</>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>

			{error ? (
				<p className="px-4 pt-2 text-11px text-red-11">{error}</p>
			) : null}

			<div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border">
				{folderMode ? (
					<span className="text-10px text-text-muted">
						{t("folderModeFooter")}
					</span>
				) : folderAction ? (
					<button
						type="button"
						disabled={!active || busyMutating}
						title={t("folderActionTitle", { action: folderAction })}
						onClick={() => void useFolder(currentFolderId)}
						className="text-10px px-2 py-1.5 rounded-lg border border-border text-text-secondary disabled:opacity-50"
					>
						{t("folderActionHere", { action: folderAction })}
					</button>
				) : (
					<span className="text-10px text-text-muted">
						{t("pickOnePhotoFooter")}
					</span>
				)}
				<div className="flex items-center gap-2">
					{folderMode ? (
						<button
							type="button"
							disabled={!active || busyMutating}
							onClick={confirmCurrentFolder}
							className="text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
						>
							{folderConfirmLabel ?? t("useThisFolder")}
						</button>
					) : (
						<>
							<span className="text-10px text-text-muted">
								{t("selectedCount", { count: selectedList.length })}
							</span>
							<button
								type="button"
								disabled={!canConfirm || confirming}
								onClick={() => void confirmItems(selectedList)}
								className="text-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50"
							>
								{confirming ? (
									<Loader2 size={12} className="animate-spin" />
								) : selectedList.length === 0 ? (
									t("update")
								) : multiple ? (
									t("addN", { count: selectedList.length })
								) : (
									t("add")
								)}
							</button>
						</>
					)}
				</div>
			</div>
			<SourceFilePreviewDialog
				file={preview?.file ?? null}
				siblings={preview?.siblings}
				onSelect={(file) => setPreview((p) => (p ? { ...p, file } : null))}
				embedded
				onClose={() => setPreview(null)}
			/>
		</div>
	);

	if (embedded) return card;

	return (
		<EditorModalPortal>
			{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes; Escape closes via the keydown listener on document */}
			<div className={EDITOR_PICKER_OVERLAY_CLASS} onClick={onClose}>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: stops clicks inside the card reaching the backdrop's close; not a control */}
				<div onClick={(e) => e.stopPropagation()}>{card}</div>
			</div>
		</EditorModalPortal>
	);
}

export type LibrarySourceHint = {
	url?: string;
	name: string;
	contentType?: string;
};

export function LibraryFileAttachButtons({
	title,
	accept,
	multiple = true,
	localAccept,
	onLibrary,
	onLocal,
	disabled,
	sourceFiles,
	pickedUrls = [],
	onRemove,
	afterChoose,
	embedded = false,
}: {
	title: string;
	accept: LibraryFileKind[];
	multiple?: boolean;
	localAccept: string;
	onLibrary: (files: LibraryPickedFile[]) => void | Promise<void>;
	onLocal: (files: FileList) => void | Promise<void>;
	disabled?: boolean;
	/** Files already checked under Sources — shown as one-click picks. */
	sourceFiles?: LibrarySourceHint[];
	pickedUrls?: string[];
	onRemove?: (url: string) => void;
	/** Extra actions under "Choose from Sources" (e.g. photo → 3D mesh). */
	afterChoose?: React.ReactNode;
	/** Expand the library picker in this panel instead of a second overlay. */
	embedded?: boolean;
}) {
	const t = useTranslations("editorPanelsA.libraryFilePicker");
	const [open, setOpen] = useState(false);
	const inputRef = useRef<HTMLInputElement | null>(null);
	// The in-place picker replaces its button; closing it puts focus back there.
	const refocusChoose = useRef(false);
	const closePicker = () => {
		refocusChoose.current = embedded;
		setOpen(false);
	};
	const setChooseRef = (el: HTMLButtonElement | null) => {
		if (!el || !refocusChoose.current) return;
		refocusChoose.current = false;
		el.focus({ preventScroll: true });
	};
	const fromSources = (() => {
		const seen = new Set<string>();
		return (sourceFiles ?? []).filter((f) => {
			if (!f.url || seen.has(f.url)) return false;
			if (!matchesLibraryAccept(libraryFileKind(f.name, f.contentType), accept))
				return false;
			seen.add(f.url);
			return true;
		});
	})();
	const picked = new Set(pickedUrls);

	return (
		<div className="space-y-1.5">
			{fromSources.length > 0 ? (
				<ul className="max-h-36 overflow-y-auto rounded-lg border border-border divide-y divide-border bg-background-secondary">
					{fromSources.map((f, i) => {
						const kind = libraryFileKind(f.name, f.contentType);
						const on = Boolean(f.url && picked.has(f.url));
						return (
							<li key={`${f.url}:${i}`}>
								<button
									type="button"
									disabled={disabled}
									onClick={() => {
										if (!f.url) return;
										if (on) {
											onRemove?.(f.url);
											return;
										}
										void onLibrary([
											{ url: f.url, name: f.name, contentType: f.contentType },
										]);
									}}
									className={`w-full flex items-center gap-2 px-2 py-1.5 text-left disabled:opacity-50 ${
										on ? "bg-primary/10" : ""
									}`}
								>
									{kind === "image" ? (
										<img
											src={f.url}
											alt=""
											className="w-8 h-8 rounded object-cover shrink-0"
										/>
									) : (
										<span className="w-8 h-8 rounded bg-background flex items-center justify-center shrink-0">
											{kind === "video" ? (
												<Film size={12} className="text-text-muted" />
											) : kind === "audio" ? (
												<Music size={12} className="text-text-muted" />
											) : kind === "document" ? (
												<FileText size={12} className="text-text-muted" />
											) : (
												<ModelIcon size={12} className="text-text-muted" />
											)}
										</span>
									)}
									<span className="min-w-0 flex-1 text-11px text-text-primary truncate">
										{f.name}
									</span>
									<span
										className={`text-10px shrink-0 ${on ? "text-text-secondary" : "text-primary"}`}
									>
										{on ? t("remove") : t("use")}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			) : (
				<p className="text-10px text-text-muted">
					{t("noSourceFiles")}
				</p>
			)}
			{open && embedded ? (
				<LibraryFilePicker
					embedded
					title={title}
					accept={accept}
					multiple={multiple}
					alreadyPicked={pickedUrls}
					onRemove={onRemove}
					onClose={closePicker}
					onPick={onLibrary}
				/>
			) : (
				<button
					ref={setChooseRef}
					type="button"
					disabled={disabled}
					onClick={() => setOpen(true)}
					className="w-full inline-flex items-center justify-center gap-1.5 text-11px px-2 py-2 rounded-lg border border-dashed border-border text-text-primary disabled:opacity-50"
				>
					<HardDrive size={12} />
					{t("chooseFromSources")}
				</button>
			)}
			<button
				type="button"
				disabled={disabled}
				onClick={() => inputRef.current?.click()}
				className="text-10px text-text-muted hover:text-text-secondary"
			>
				{t("orUploadFromComputer")}
			</button>
			{afterChoose}
			<input
				ref={inputRef}
				type="file"
				accept={localAccept}
				multiple={multiple}
				className="sr-only"
				onChange={(e) => {
					if (e.target.files?.length) void onLocal(e.target.files);
					e.target.value = "";
				}}
			/>
			{open && !embedded ? (
				<LibraryFilePicker
					title={title}
					accept={accept}
					multiple={multiple}
					alreadyPicked={pickedUrls}
					onRemove={onRemove}
					onClose={() => setOpen(false)}
					onPick={onLibrary}
				/>
			) : null}
		</div>
	);
}
