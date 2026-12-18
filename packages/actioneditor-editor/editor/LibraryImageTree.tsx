"use client";

import {
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Eye,
	Folder,
	HardDrive,
	Loader2,
	Upload,
	User,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SourceProvider } from "../services/pipeline-source-upload";
import { useAvatarsStore } from "../stores/avatars-store";
import { libraryFileKind } from "./library-file-kind";
import {
	type BrowseEntry,
	listSourceItems,
	loadLibrarySources,
	persistLibraryImage,
	rootFolderId,
	type TreeSource,
	uploadLibraryImage,
} from "./library-source-browse";
import { MoveSourceFileButton } from "./MoveSourceFileButton";
import {
	SourceSearchField,
	type SourceSearchHit,
	useSourceSearch,
} from "./SourceSearch";
import {
	canPreviewSourceFile,
	type SourcePreviewFile,
} from "./source-file-preview";

type TreeFolder = { id: string; name: string };

function providerIcon(provider: SourceProvider) {
	switch (provider) {
		case "HighLevel":
			return <Cloud size={14} className="text-emerald-11 shrink-0" />;
		default:
			return <HardDrive size={14} className="text-cyan-11 shrink-0" />;
	}
}

function browsePreviewFile(
	src: TreeSource,
	item: BrowseEntry,
): SourcePreviewFile {
	return {
		name: item.name,
		url: item.url ?? undefined,
		contentType: item.contentType,
		fileId: item.id,
		provider: src.provider,
		sourceId: src.id,
	};
}

function avatarStillImages<T extends { url: string; kind?: string | null }>(images: T[]): T[] {
	return images.filter(
		(img) => img.kind !== "model" && !/\.(glb|gltf|vrm)(\?|$)/i.test(img.url),
	);
}

function avatarImagePreview(
	img: { name?: string; url: string },
	avatarName: string,
	/** Shown when neither the photo nor the avatar has a name ("Photo 2"). */
	fallbackName: string,
): SourcePreviewFile {
	return {
		name: img.name || avatarName || fallbackName,
		url: img.url,
		contentType: "image/*",
	};
}

function searchHitPreview(hit: SourceSearchHit): SourcePreviewFile {
	return {
		name: hit.item.name,
		url: hit.item.url,
		contentType: hit.item.contentType,
		fileId: hit.item.id,
		provider: hit.provider === "HighLevel" ? "HighLevel" : "SharedStorage",
		sourceId: hit.sourceId,
	};
}

function PreviewEyeButton({
	file,
	siblings,
	onPreview,
}: {
	file: SourcePreviewFile;
	siblings: SourcePreviewFile[];
	onPreview: (file: SourcePreviewFile, siblings: SourcePreviewFile[]) => void;
}) {
	const t = useTranslations("editorPanelsA.libraryImageTree");
	if (!canPreviewSourceFile(file)) return null;
	return (
		<button
			type="button"
			title={t("preview")}
			aria-label={t("previewFile", { name: file.name })}
			onClick={() => onPreview(file, siblings)}
			className="p-1.5 rounded text-text-muted hover:text-primary shrink-0"
		>
			<Eye size={12} />
		</button>
	);
}

export function LibraryImageTree({
	selectedUrls,
	max,
	onToggle,
	onAdd,
	onPreview,
}: {
	selectedUrls: string[];
	max: number;
	onToggle: (url: string) => void;
	onAdd?: (urls: string[]) => void;
	onPreview: (file: SourcePreviewFile, siblings: SourcePreviewFile[]) => void;
}) {
	const t = useTranslations("editorPanelsA.libraryImageTree");
	const photoName = (index?: number) =>
		index != null ? t("photoN", { n: index + 1 }) : t("photo");
	// Source names come from lib in English; name the built-in ones here.
	const sourceLabel = (src: TreeSource) =>
		src.provider === "SharedStorage" ? t("myFiles") : src.name;
	const [sources, setSources] = useState<TreeSource[]>([]);
	const [loadingSources, setLoadingSources] = useState(true);
	const [expandedId, setExpandedId] = useState("");
	const [stack, setStack] = useState<TreeFolder[]>([]);
	const [items, setItems] = useState<BrowseEntry[]>([]);
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [uploading, setUploading] = useState(false);
	const [avatarsOpen, setAvatarsOpen] = useState(true);
	const [searchQuery, setSearchQuery] = useState("");
	const search = useSourceSearch(searchQuery, {
		kinds: "media",
		transcripts: false,
		moments: false,
	});
	const searchImages = search.hits.filter(
		(hit) =>
			libraryFileKind(hit.item.name, hit.item.contentType, hit.item.url) ===
			"image",
	);
	const didAutoExpand = useRef(false);
	const uploadInputRef = useRef<HTMLInputElement | null>(null);
	const avatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	// /api/avatars is already scoped to owner + sharee (listAccessibleAvatars).

	const expanded = sources.find((s) => s.id === expandedId) ?? null;
	const selected = new Set(selectedUrls);
	/**
	 * Full, and picking another would have to be refused.
	 *
	 * Never true for a single pick: with room for one, choosing a different
	 * image is a change of mind, not an overflow. Refusing it would mean
	 * clearing the current pick before every swap, and the caller replaces its
	 * one url on the same `onToggle` either way.
	 */
	const atMax = max > 1 && selectedUrls.length >= max;
	const currentFolderId = stack.length
		? stack[stack.length - 1].id
		: expanded
			? rootFolderId(expanded.provider)
			: "";

	useEffect(() => {
		let cancelled = false;
		setLoadingSources(true);
		void loadLibrarySources().then((next) => {
			if (cancelled) return;
			setSources(next);
			setLoadingSources(false);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		void fetchAvatars();
	}, [fetchAvatars]);

	const browse = useCallback(async (src: TreeSource, folderId: string) => {
		setBrowsing(true);
		setError(null);
		try {
			setItems(await listSourceItems(src, folderId));
		} catch (e) {
			setItems([]);
			setError(e instanceof Error ? e.message : t("openFolderFailed"));
		} finally {
			setBrowsing(false);
		}
	}, [t]);

	const openSource = useCallback(
		(src: TreeSource) => {
			if (expandedId === src.id) {
				setExpandedId("");
				return;
			}
			setExpandedId(src.id);
			setStack([]);
			void browse(src, rootFolderId(src.provider));
		},
		[browse, expandedId],
	);

	useEffect(() => {
		if (loadingSources || sources.length === 0 || didAutoExpand.current) return;
		didAutoExpand.current = true;
		openSource(sources[0]);
	}, [loadingSources, openSource, sources]);

	const goCrumb = (index: number) => {
		if (!expanded) return;
		if (index < 0) {
			setStack([]);
			void browse(expanded, rootFolderId(expanded.provider));
			return;
		}
		const next = stack.slice(0, index + 1);
		setStack(next);
		void browse(expanded, next[next.length - 1].id);
	};

	const enterFolder = (folder: BrowseEntry) => {
		if (!expanded) return;
		setStack((prev) => [...prev, { id: folder.id, name: folder.name }]);
		void browse(expanded, folder.id);
	};

	const pickImage = async (item: BrowseEntry) => {
		if (!expanded) return;
		if (item.url && selected.has(item.url)) {
			onToggle(item.url);
			return;
		}
		if (atMax) {
			setError(t("pickUpTo", { max }));
			return;
		}
		setPendingId(item.id);
		setError(null);
		try {
			const persisted = await persistLibraryImage(expanded, item);
			if (!item.url) {
				setItems((prev) =>
					prev.map((it) =>
						it.id === item.id ? { ...it, url: persisted.url } : it,
					),
				);
			}
			onToggle(persisted.url);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("addImageFailed"));
		} finally {
			setPendingId(null);
		}
	};

	const uploadHere = async (fileList: FileList | null) => {
		if (!expanded || !fileList?.length) return;
		setUploading(true);
		setError(null);
		const added: string[] = [];
		const uploadedRows: BrowseEntry[] = [];
		try {
			for (const file of Array.from(fileList)) {
				const uploaded = await uploadLibraryImage(
					expanded,
					currentFolderId,
					file,
				);
				const persisted = uploaded.url
					? { url: uploaded.url, name: uploaded.name }
					: await persistLibraryImage(expanded, uploaded);
				added.push(persisted.url);
				uploadedRows.push({ ...uploaded, url: persisted.url });
			}
			const listed = await listSourceItems(expanded, currentFolderId);
			setItems(
				listed.map((it) => {
					if (it.url) return it;
					const hit = uploadedRows.find(
						(row) => row.id === it.id || row.name === it.name,
					);
					return hit?.url ? { ...it, url: hit.url } : it;
				}),
			);
			if (added.length > 0) onAdd?.(added);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("uploadImageFailed"));
		} finally {
			setUploading(false);
		}
	};

	const folders = items.filter((it) => it.type === "folder");
	const images = items.filter(
		(it) => it.type === "file" && it.kind === "image",
	);
	const selectedInView = images.filter(
		(it) => it.url && selected.has(it.url),
	).length;
	const avatarRows = avatars.filter(
		(a) =>
			(a.role === "owner" || a.role === "user") && avatarStillImages(a.sourceImages).length > 0,
	);
	const selectedAvatarCount = avatarRows.reduce(
		(n, a) => n + avatarStillImages(a.sourceImages).filter((img) => selected.has(img.url)).length,
		0,
	);

	const pickUrl = (url: string) => {
		if (selected.has(url)) {
			onToggle(url);
			return;
		}
		if (atMax) {
			setError(t("pickUpTo", { max }));
			return;
		}
		onToggle(url);
	};

	const pickSearchHit = async (hit: SourceSearchHit) => {
		if (hit.item.url && selected.has(hit.item.url)) {
			onToggle(hit.item.url);
			return;
		}
		if (atMax) {
			setError(t("pickUpTo", { max }));
			return;
		}
		setPendingId(hit.key);
		setError(null);
		try {
			const src: TreeSource = {
				provider: hit.provider === "HighLevel" ? "HighLevel" : "SharedStorage",
				id: hit.sourceId,
				name: hit.accountName,
			};
			const persisted = await persistLibraryImage(src, {
				id: hit.item.id,
				type: "file",
				name: hit.item.name,
				url: hit.item.url ?? null,
				contentType: hit.item.contentType,
				kind: "image",
			});
			onToggle(persisted.url);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("addImageFailed"));
		} finally {
			setPendingId(null);
		}
	};

	const searchQ = searchQuery.trim().toLowerCase();
	const avatarSearchRows = search.active
		? avatarRows.flatMap((avatar) =>
				avatarStillImages(avatar.sourceImages)
					.filter((img) =>
						(img.name || avatar.name).toLowerCase().includes(searchQ),
					)
					.map((img) => ({ avatar, img })),
			)
		: [];
	const searchPreviewSiblings = [
		...avatarSearchRows.map(({ avatar, img }) =>
			avatarImagePreview(img, avatar.name, photoName()),
		),
		...searchImages.map(searchHitPreview),
	];
	const folderPreviewSiblings = expanded
		? images.map((item) => browsePreviewFile(expanded, item))
		: [];

	return (
		<div className="rounded-lg border border-border bg-background overflow-hidden">
			<div className="px-2 pt-2 pb-1.5 border-b border-border">
				<SourceSearchField
					query={searchQuery}
					onQueryChange={setSearchQuery}
					searching={search.loading}
					placeholder={t("searchImages")}
				/>
			</div>
			<div className="max-h-80 overflow-y-auto">
				{search.active ? (
					<div className="p-1.5 space-y-0.5">
						{search.loading &&
						searchImages.length === 0 &&
						avatarSearchRows.length === 0 ? (
							<p className="px-2 py-4 text-11px text-text-muted flex items-center gap-1.5">
								<Loader2 size={12} className="animate-spin" /> {t("searchingImages")}
							</p>
						) : avatarSearchRows.length === 0 && searchImages.length === 0 ? (
							<p className="px-2 py-4 text-11px text-text-muted">
								{search.error || t("noMatchingImages")}
							</p>
						) : (
							<>
								{avatarSearchRows.map(({ avatar, img }) => {
									const on = selected.has(img.url);
									const previewFile = avatarImagePreview(img, avatar.name, photoName());
									return (
										<div
											key={`avatar:${avatar.id}:${img.url}`}
											className={`w-full flex items-center gap-1 px-2 py-1.5 rounded-md ${
												on
													? "bg-primary/10 border border-primary/30"
													: "hover:bg-background-tertiary border border-transparent"
											}`}
										>
											<button
												type="button"
												disabled={!on && atMax}
												onClick={() => pickUrl(img.url)}
												className="flex-1 min-w-0 flex items-center gap-2 text-left disabled:opacity-50"
											>
												<span
													className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
														on
															? "bg-primary border-primary"
															: "border-text-muted"
													}`}
												>
													{on ? (
														<Check size={9} className="text-gray-12" />
													) : null}
												</span>
												<img
													src={img.url}
													alt=""
													className="w-8 h-8 rounded object-cover bg-background-secondary shrink-0"
												/>
												<span className="min-w-0 flex-1">
													<span className="text-11px text-text-primary truncate block">
														{img.name || avatar.name}
													</span>
													<span className="text-9px text-text-muted truncate block">
														{avatar.name}
													</span>
												</span>
											</button>
											<PreviewEyeButton
												file={previewFile}
												siblings={searchPreviewSiblings}
												onPreview={onPreview}
											/>
										</div>
									);
								})}
								{searchImages.map((hit) => {
									const on = Boolean(
										hit.item.url && selected.has(hit.item.url),
									);
									const busy = pendingId === hit.key;
									const previewFile = searchHitPreview(hit);
									return (
										<div
											key={hit.key}
											className={`w-full flex items-center gap-1 px-2 py-1.5 rounded-md ${
												on
													? "bg-primary/10 border border-primary/30"
													: "hover:bg-background-tertiary border border-transparent"
											}`}
										>
											<button
												type="button"
												disabled={busy || (!on && atMax)}
												onClick={() => void pickSearchHit(hit)}
												className="flex-1 min-w-0 flex items-center gap-2 text-left disabled:opacity-50"
											>
												<span
													className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
														on
															? "bg-primary border-primary"
															: "border-text-muted"
													}`}
												>
													{busy ? (
														<Loader2
															size={9}
															className="animate-spin text-gray-12"
														/>
													) : on ? (
														<Check size={9} className="text-gray-12" />
													) : null}
												</span>
												{hit.item.url ? (
													<img
														src={hit.item.url}
														alt=""
														className="w-8 h-8 rounded object-cover bg-background-secondary shrink-0"
													/>
												) : (
													<span className="w-8 h-8 rounded bg-background-secondary shrink-0" />
												)}
												<span className="min-w-0 flex-1">
													<span className="text-11px text-text-primary truncate block">
														{hit.item.name}
													</span>
													<span className="text-9px text-text-muted truncate block">
														{hit.accountName}
													</span>
												</span>
											</button>
											<PreviewEyeButton
												file={previewFile}
												siblings={searchPreviewSiblings}
												onPreview={onPreview}
											/>
											{hit.provider === "HighLevel" ||
											hit.provider === "SharedStorage" ? (
												<MoveSourceFileButton
													provider={hit.provider}
													sourceId={
														hit.provider === "SharedStorage"
															? "__shared_storage__"
															: hit.sourceId
													}
													sourceName={hit.accountName}
													fileId={hit.item.id}
													fileName={hit.item.name}
													onMoved={() => {
														if (expanded)
															void browse(expanded, currentFolderId);
													}}
												/>
											) : null}
										</div>
									);
								})}
							</>
						)}
					</div>
				) : (
					<>
						{avatarRows.length > 0 ? (
							<div className="border-b border-border">
								<button
									type="button"
									onClick={() => setAvatarsOpen((v) => !v)}
									className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary"
								>
									{avatarsOpen ? (
										<ChevronDown
											size={12}
											className="text-text-muted shrink-0"
										/>
									) : (
										<ChevronRight
											size={12}
											className="text-text-muted shrink-0"
										/>
									)}
									<User size={14} className="text-violet-11 shrink-0" />
									<span className="text-11px font-medium text-text-primary truncate flex-1">
										{t("avatars")}
									</span>
									{selectedAvatarCount > 0 ? (
										<span className="text-10px bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-medium">
											{selectedAvatarCount}
										</span>
									) : (
										<span className="text-10px text-text-muted">
											{avatarRows.reduce(
												(n, a) => n + avatarStillImages(a.sourceImages).length,
												0,
											)}
										</span>
									)}
								</button>
								{avatarsOpen
									? avatarRows.map((avatar) => (
											<div key={avatar.id} className="px-2 pb-1">
												<p className="px-2 pt-1 text-10px text-text-muted truncate">
													{avatar.name}
												</p>
												{avatarStillImages(avatar.sourceImages).map((img, i) => {
													const on = selected.has(img.url);
													const previewFile = avatarImagePreview(
														img,
														avatar.name,
														photoName(i),
													);
													const avatarSiblings = avatarStillImages(avatar.sourceImages).map(
														(photo, j) =>
															avatarImagePreview(photo, avatar.name, photoName(j)),
													);
													return (
														<div
															key={`${avatar.id}:${img.url}`}
															className={`w-full flex items-center gap-1 px-2 py-1.5 rounded-md ${
																on
																	? "bg-primary/10 border border-primary/30"
																	: "hover:bg-background-tertiary border border-transparent"
															}`}
														>
															<button
																type="button"
																disabled={!on && atMax}
																onClick={() => pickUrl(img.url)}
																className="flex-1 min-w-0 flex items-center gap-2 text-left disabled:opacity-50"
															>
																<span
																	className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
																		on
																			? "bg-primary border-primary"
																			: "border-text-muted"
																	}`}
																>
																	{on ? (
																		<Check size={9} className="text-gray-12" />
																	) : null}
																</span>
																<img
																	src={img.url}
																	alt=""
																	className="w-8 h-8 rounded object-cover bg-background-secondary shrink-0"
																/>
																<span className="text-11px text-text-primary truncate">
																	{img.name || photoName(i)}
																</span>
															</button>
															<PreviewEyeButton
																file={previewFile}
																siblings={avatarSiblings}
																onPreview={onPreview}
															/>
														</div>
													);
												})}
											</div>
										))
									: null}
							</div>
						) : null}
						{loadingSources ? (
							<p className="px-3 py-4 text-11px text-text-muted flex items-center gap-1.5">
								<Loader2 size={12} className="animate-spin" />{" "}
								{t("loadingLocations")}
							</p>
						) : (
							sources.map((src) => {
								const isOpen = expandedId === src.id;
								return (
									<div
										key={`${src.provider}:${src.id}`}
										className="border-b border-border last:border-b-0"
									>
										<button
											type="button"
											onClick={() => openSource(src)}
											className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary"
										>
											{isOpen ? (
												<ChevronDown
													size={12}
													className="text-text-muted shrink-0"
												/>
											) : (
												<ChevronRight
													size={12}
													className="text-text-muted shrink-0"
												/>
											)}
											{providerIcon(src.provider)}
											<span className="text-11px font-medium text-text-primary truncate flex-1">
												{sourceLabel(src)}
											</span>
											{isOpen && selectedInView > 0 ? (
												<span className="text-10px bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-medium">
													{selectedInView}
												</span>
											) : null}
										</button>
										{isOpen ? (
											<div className="px-2 pb-2">
												{stack.length > 0 ? (
													<div className="flex items-center gap-1 px-2 py-1 mb-1 text-10px text-text-muted overflow-x-auto">
														<button
															type="button"
															className="hover:text-text-primary shrink-0"
															onClick={() => goCrumb(-1)}
														>
															{t("root")}
														</button>
														{stack.map((f, i) => (
															<span
																key={`${f.id}:${i}`}
																className="flex items-center gap-1 min-w-0"
															>
																<ChevronRight size={8} className="shrink-0" />
																<button
																	type="button"
																	className={`truncate ${
																		i === stack.length - 1
																			? "text-text-primary font-medium"
																			: "text-text-secondary hover:text-text-primary"
																	}`}
																	onClick={() => goCrumb(i)}
																>
																	{f.name}
																</button>
															</span>
														))}
													</div>
												) : null}
												{browsing ? (
													<div className="flex items-center justify-center py-4">
														<Loader2
															size={14}
															className="animate-spin text-text-muted"
														/>
													</div>
												) : folders.length === 0 && images.length === 0 ? (
													<p className="text-10px text-text-muted px-2 py-3 text-center">
														{t("noPhotos")}
													</p>
												) : (
													<>
														{folders.map((folder) => (
															<button
																key={folder.id}
																type="button"
																onClick={() => enterFolder(folder)}
																className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-background-tertiary"
															>
																<Folder
																	size={14}
																	className="text-amber-11 shrink-0"
																/>
																<span className="text-11px text-text-primary truncate flex-1">
																	{folder.name}
																</span>
																<ChevronRight
																	size={12}
																	className="text-text-muted shrink-0"
																/>
															</button>
														))}
														{images.map((item) => {
															const on = Boolean(
																item.url && selected.has(item.url),
															);
															const busy = pendingId === item.id;
															const previewFile = expanded
																? browsePreviewFile(expanded, item)
																: null;
															return (
																<div
																	key={item.id}
																	className={`w-full flex items-center gap-1 px-2 py-1.5 rounded-md ${
																		on
																			? "bg-primary/10 border border-primary/30"
																			: "hover:bg-background-tertiary border border-transparent"
																	}`}
																>
																	<button
																		type="button"
																		disabled={busy || (!on && atMax)}
																		onClick={() => void pickImage(item)}
																		className="flex-1 min-w-0 flex items-center gap-2 text-left disabled:opacity-50"
																	>
																		<span
																			className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
																				on
																					? "bg-primary border-primary"
																					: "border-text-muted"
																			}`}
																		>
																			{busy ? (
																				<Loader2
																					size={9}
																					className="animate-spin text-gray-12"
																				/>
																			) : on ? (
																				<Check
																					size={9}
																					className="text-gray-12"
																				/>
																			) : null}
																		</span>
																		{item.url ? (
																			<img
																				src={item.url}
																				alt=""
																				className="w-8 h-8 rounded object-cover bg-background-secondary shrink-0"
																			/>
																		) : (
																			<span className="w-8 h-8 rounded bg-background-secondary shrink-0" />
																		)}
																		<span className="text-11px text-text-primary truncate">
																			{item.name}
																		</span>
																	</button>
																	{previewFile ? (
																		<PreviewEyeButton
																			file={previewFile}
																			siblings={folderPreviewSiblings}
																			onPreview={onPreview}
																		/>
																	) : null}
																	{expanded ? (
																		<MoveSourceFileButton
																			provider={expanded.provider}
																			sourceId={expanded.id}
																			sourceName={expanded.name}
																			fileId={item.id}
																			fileName={item.name}
																			currentFolderId={currentFolderId}
																			onMoved={() =>
																				void browse(expanded, currentFolderId)
																			}
																		/>
																	) : null}
																</div>
															);
														})}
													</>
												)}
												{browsing ? null : (
													<div className="mt-2 pt-2 border-t border-border">
														<input
															ref={isOpen ? uploadInputRef : undefined}
															type="file"
															accept="image/*"
															multiple
															className="sr-only"
															onChange={(e) => {
																void uploadHere(e.target.files);
																e.target.value = "";
															}}
														/>
														<button
															type="button"
															disabled={uploading}
															onClick={() => uploadInputRef.current?.click()}
															className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 disabled:opacity-50"
														>
															{uploading ? (
																<Loader2 size={12} className="animate-spin" />
															) : (
																<Upload size={12} />
															)}
															{uploading ? t("uploading") : t("upload")}
														</button>
													</div>
												)}
											</div>
										) : null}
									</div>
								);
							})
						)}
					</>
				)}
			</div>
			{error ? (
				<p className="px-3 py-1.5 text-10px text-red-11 border-t border-border">
					{error}
				</p>
			) : null}
		</div>
	);
}
