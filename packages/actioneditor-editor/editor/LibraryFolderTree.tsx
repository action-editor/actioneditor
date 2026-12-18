"use client";

import {
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Folder,
	FolderPlus,
	HardDrive,
	Loader2,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudSourceProvider, SourceProvider } from "../services/pipeline-source-upload";
import {
	createLibraryFolder,
	listSourceItems,
	loadLibrarySources,
	rootFolderId,
	type TreeSource,
} from "./library-source-browse";
import {
	isLibraryFolderRoot,
	sameLibraryFolderPick,
	type LibraryFolderPick,
} from "./library-folder-pick";

type TreeFolder = { id: string; name: string };

function providerIcon(provider: SourceProvider) {
	switch (provider) {
		case "HighLevel":
			return <Cloud size={14} className="text-emerald-11 shrink-0" />;
		default:
			return <HardDrive size={14} className="text-cyan-11 shrink-0" />;
	}
}

function sameDest(
	dest: LibraryFolderPick,
	provider: CloudSourceProvider,
	sourceId: string,
	folderId: string,
): boolean {
	return sameLibraryFolderPick(dest, { provider, sourceId, folderId });
}

function pickOf(
	src: TreeSource,
	folderId: string,
	folderName: string,
): LibraryFolderPick {
	return {
		provider: src.provider,
		sourceId: src.id,
		folderId,
		folderName,
		sourceName: src.name,
	};
}

async function listFolders(
	src: TreeSource,
	folderId: string,
): Promise<TreeFolder[]> {
	const items = await listSourceItems(src, folderId);
	return items
		.filter((it) => it.type === "folder")
		.map((it) => ({ id: it.id, name: it.name }));
}

export function LibraryFolderTree({
	dest,
	onPick,
	hideStatusBar = false,
}: {
	dest: LibraryFolderPick;
	onPick: (folder: LibraryFolderPick) => void;
	hideStatusBar?: boolean;
}) {
	const t = useTranslations("editorPanelsA.libraryFolderTree");
	// Source names come from lib in English; name the built-in ones here.
	const sourceLabel = (provider: SourceProvider, name: string) =>
		provider === "SharedStorage" ? t("myFiles") : name;
	const destLabel = isLibraryFolderRoot(dest)
		? sourceLabel(dest.provider, dest.sourceName)
		: `${sourceLabel(dest.provider, dest.sourceName)} / ${dest.folderName}`;
	const [sources, setSources] = useState<TreeSource[]>([]);
	const [loadingSources, setLoadingSources] = useState(true);
	const [expandedId, setExpandedId] = useState("");
	const [stack, setStack] = useState<TreeFolder[]>([]);
	const [folders, setFolders] = useState<TreeFolder[]>([]);
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [savingFolder, setSavingFolder] = useState(false);
	const didAutoExpand = useRef(false);

	const expanded = sources.find((s) => s.id === expandedId) ?? null;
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

	const browse = useCallback(async (src: TreeSource, folderId: string) => {
		setBrowsing(true);
		setError(null);
		try {
			setFolders(await listFolders(src, folderId));
		} catch (e) {
			setFolders([]);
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
			const destHere =
				dest.provider === src.provider && dest.sourceId === src.id;
			const startId = destHere ? dest.folderId : rootFolderId(src.provider);
			const startStack =
				destHere && !isLibraryFolderRoot(dest)
					? [{ id: dest.folderId, name: dest.folderName }]
					: [];
			setExpandedId(src.id);
			setStack(startStack);
			setCreating(false);
			setNewName("");
			onPick(pickOf(src, startId, startStack[0]?.name ?? src.name));
			void browse(src, startId);
		},
		[browse, dest, expandedId, onPick],
	);

	useEffect(() => {
		if (loadingSources || sources.length === 0 || didAutoExpand.current) return;
		didAutoExpand.current = true;
		const match =
			sources.find(
				(s) => s.provider === dest.provider && s.id === dest.sourceId,
			) ?? sources[0];
		openSource(match);
	}, [dest.provider, dest.sourceId, loadingSources, openSource, sources]);

	const goCrumb = (index: number) => {
		if (!expanded) return;
		if (index < 0) {
			setStack([]);
			onPick(pickOf(expanded, rootFolderId(expanded.provider), expanded.name));
			void browse(expanded, rootFolderId(expanded.provider));
			return;
		}
		const next = stack.slice(0, index + 1);
		setStack(next);
		onPick(pickOf(expanded, next[next.length - 1].id, next[next.length - 1].name));
		void browse(expanded, next[next.length - 1].id);
	};

	const enterFolder = (folder: TreeFolder) => {
		if (!expanded) return;
		const next = [...stack, folder];
		setStack(next);
		onPick(pickOf(expanded, folder.id, folder.name));
		void browse(expanded, folder.id);
	};

	const createFolder = async () => {
		if (!expanded) return;
		const name = newName.trim();
		if (!name) return;
		setSavingFolder(true);
		setError(null);
		try {
			await createLibraryFolder(expanded, currentFolderId, name);
			setNewName("");
			setCreating(false);
			await browse(expanded, currentFolderId);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("createFolderFailed"));
		} finally {
			setSavingFolder(false);
		}
	};

	return (
		<div className="rounded-lg border border-border bg-background overflow-hidden">
			{hideStatusBar ? null : (
				<div className="px-3 py-2 bg-primary/10 border-b border-border flex items-center gap-2">
					<Check size={12} className="text-primary shrink-0" />
					<span className="text-11px text-primary font-medium truncate">
						{t("savingTo", { label: destLabel })}
					</span>
				</div>
			)}
			<div className="max-h-52 overflow-y-auto">
				{loadingSources ? (
					<p className="px-3 py-4 text-11px text-text-muted flex items-center gap-1.5">
						<Loader2 size={12} className="animate-spin" /> {t("loadingLocations")}
					</p>
				) : (
					sources.map((src) => {
						const isOpen = expandedId === src.id;
						const destHere =
							dest.provider === src.provider && dest.sourceId === src.id;
						return (
							<div
								key={`${src.provider}:${src.id}`}
								className="border-b border-border last:border-b-0"
							>
								<button
									type="button"
									onClick={() => openSource(src)}
									className={`w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary ${
										destHere && !isOpen ? "bg-primary/10" : ""
									}`}
								>
									{isOpen ? (
										<ChevronDown size={12} className="text-text-muted shrink-0" />
									) : (
										<ChevronRight size={12} className="text-text-muted shrink-0" />
									)}
									{providerIcon(src.provider)}
									<span className="text-11px font-medium text-text-primary truncate flex-1">
										{sourceLabel(src.provider, src.name)}
									</span>
									{destHere ? (
										<span className="text-10px bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-medium">
											1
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
										) : folders.length === 0 ? (
											<p className="text-10px text-text-muted px-2 py-3 text-center">
												{t("noFolders")}
											</p>
										) : (
											folders.map((folder) => {
												const on = sameDest(
													dest,
													src.provider,
													src.id,
													folder.id,
												);
												return (
													<button
														key={folder.id}
														type="button"
														onClick={() => enterFolder(folder)}
														className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left ${
															on
																? "bg-primary/10 border border-primary/30"
																: "hover:bg-background-tertiary border border-transparent"
														}`}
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
												);
											})
										)}
										<div className="mt-2 pt-2 border-t border-border">
											{creating ? (
												<div className="flex items-center gap-1">
													<input
														autoFocus
														value={newName}
														onChange={(e) => setNewName(e.target.value)}
														onKeyDown={(e) => {
															if (e.key === "Enter") void createFolder();
															if (e.key === "Escape") {
																setCreating(false);
																setNewName("");
															}
														}}
														placeholder={t("folderNamePlaceholder")}
														className="flex-1 min-w-0 bg-background-tertiary border border-border rounded-md px-2 py-1 text-11px text-text-primary placeholder:text-text-muted outline-none focus:border-primary"
													/>
													<button
														type="button"
														disabled={savingFolder || !newName.trim()}
														onClick={() => void createFolder()}
														className="p-1.5 rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
														title={t("createFolder")}
													>
														{savingFolder ? (
															<Loader2 size={12} className="animate-spin" />
														) : (
															<Check size={12} />
														)}
													</button>
													<button
														type="button"
														onClick={() => {
															setCreating(false);
															setNewName("");
														}}
														className="p-1.5 rounded-md text-text-muted hover:bg-background-tertiary"
														title={t("cancel")}
													>
														<X size={12} />
													</button>
												</div>
											) : (
												<button
													type="button"
													onClick={() => setCreating(true)}
													className="w-full flex items-center justify-center gap-1 px-2 py-1.5 rounded-md border border-dashed border-border text-11px text-text-secondary hover:text-text-primary hover:border-primary/50"
												>
													<FolderPlus size={12} /> {t("folder")}
												</button>
											)}
										</div>
									</div>
								) : null}
							</div>
						);
					})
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
