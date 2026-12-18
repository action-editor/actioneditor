"use client";

/**
 * Where a finished recording gets saved, chosen inside the recorder tab itself.
 *
 * This is the same set of places the editor's Sources list offers — My Files or a
 * HighLevel location — browsed with the same helpers
 * (`loadLibrarySources`, `listSourceItems`, `createLibraryFolder`), so a folder
 * made here is the folder the editor shows and there is one notion of "where my
 * media lives". It used to list *projects* instead, which meant the bytes always
 * went to the My Files root no matter what was picked and the choice only moved a
 * catalogue row; recording into a specific folder was impossible from here.
 *
 * Folders are navigated rather than listed flat, and can be created in place,
 * because having to leave the recorder to go make a folder is the common case.
 * The folder you are looking at is the save target — opening a location or
 * stepping into a folder updates it immediately, so a take cannot still be
 * aimed at yesterday's root after you already opened the folder you wanted.
 *
 * The project filing the editor asked for (via the signed link) is separate and
 * not shown here — it still happens, keyed off the token's claims.
 */

import React, { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import {
	type BrowseEntry,
	createLibraryFolder,
	listSourceItems,
	loadLibrarySources,
	rootFolderId,
	type TreeSource,
} from "@/packages/actioneditor-editor/editor/library-source-browse";
import { SHARED_STORAGE_SOURCE_ID } from "@/packages/actioneditor-editor/services/pipeline-source-upload";

export interface RecorderDestination {
	provider: TreeSource["provider"];
	/** Location id or the shared-storage sentinel. */
	sourceId: string;
	sourceName: string;
	/** `""` (or `"0"`) is that source's root. */
	folderId: string;
	/** Folder display name, for the collapsed summary. Null at the root. */
	folderName: string | null;
}

/**
 * The default: the user's own App Storage root.
 *
 * Byte-identical to where every recording went before this picker could choose,
 * so leaving it alone changes nothing.
 */
export const MY_FILES_DESTINATION: RecorderDestination = {
	provider: "SharedStorage",
	sourceId: SHARED_STORAGE_SOURCE_ID,
	sourceName: "My Files",
	folderId: "",
	folderName: null,
};

interface Crumb {
	/** `""`/`"0"` at the source root; otherwise the provider's folder id. */
	id: string;
	name: string;
}

const PROVIDER_ICON: Partial<Record<TreeSource["provider"], string>> = {
	SharedStorage: "🗂️",
	HighLevel: "☁️",
};

/** Human summary of a destination, for the collapsed row. */
export function destinationLabel(dest: RecorderDestination): string {
	return dest.folderName
		? `${dest.sourceName} / ${dest.folderName}`
		: dest.sourceName;
}

/** The save target for the location + breadcrumb the picker is showing. */
function destinationFrom(
	src: TreeSource,
	path: Crumb[],
): RecorderDestination {
	const last = path[path.length - 1];
	const atRoot = path.length <= 1;
	return {
		provider: src.provider,
		sourceId: src.id,
		sourceName: src.name,
		folderId: last?.id ?? rootFolderId(src.provider),
		folderName: atRoot ? null : last.name,
	};
}

export function DestinationPicker({
	value,
	onChange,
	disabled,
}: {
	value: RecorderDestination;
	onChange: (next: RecorderDestination) => void;
	disabled?: boolean;
}) {
	const t = useTranslations("appPages.destinationPicker");
	const [open, setOpen] = useState(false);
	const [sources, setSources] = useState<TreeSource[]>([]);
	const [sourcesLoading, setSourcesLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// Which source we're browsing. Independent of `value` so backing out of a
	// drill-down doesn't discard the committed choice.
	const [browse, setBrowse] = useState<TreeSource | null>(null);
	const [path, setPath] = useState<Crumb[]>([]);
	const [entries, setEntries] = useState<BrowseEntry[]>([]);
	const [entriesLoading, setEntriesLoading] = useState(false);

	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [saving, setSaving] = useState(false);

	const currentFolderId = path.length > 0 ? path[path.length - 1].id : "";

	const loadSources = useCallback(async () => {
		setSourcesLoading(true);
		setError(null);
		try {
			setSources(await loadLibrarySources());
		} catch {
			// loadLibrarySources swallows provider failures and still returns My
			// Files, so this is only reached if even that failed. Offer it anyway —
			// it is where the upload goes by default regardless.
			setError(t("loadLocationsFailed"));
			setSources([
				{
					provider: "SharedStorage",
					id: SHARED_STORAGE_SOURCE_ID,
					name: "My Files",
				},
			]);
		} finally {
			setSourcesLoading(false);
		}
	}, [t]);

	useEffect(() => {
		if (open && sources.length === 0 && !sourcesLoading) void loadSources();
	}, [open, sources.length, sourcesLoading, loadSources]);

	const loadEntries = useCallback(async (src: TreeSource, folderId: string) => {
		setEntriesLoading(true);
		setError(null);
		try {
			setEntries(await listSourceItems(src, folderId));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("openLocationFailed"));
			setEntries([]);
		} finally {
			setEntriesLoading(false);
		}
	}, [t]);

	const openSource = useCallback(
		(src: TreeSource) => {
			const root = rootFolderId(src.provider);
			const next = [{ id: root, name: src.name }];
			setBrowse(src);
			setPath(next);
			setCreating(false);
			setNewName("");
			onChange(destinationFrom(src, next));
			void loadEntries(src, root);
		},
		[loadEntries, onChange],
	);

	const enterFolder = useCallback(
		(folder: BrowseEntry) => {
			if (!browse) return;
			const next = [...path, { id: folder.id, name: folder.name }];
			setPath(next);
			setCreating(false);
			onChange(destinationFrom(browse, next));
			void loadEntries(browse, folder.id);
		},
		[browse, path, loadEntries, onChange],
	);

	const goToCrumb = useCallback(
		(index: number) => {
			if (!browse) return;
			const next = path.slice(0, index + 1);
			setPath(next);
			setCreating(false);
			onChange(destinationFrom(browse, next));
			void loadEntries(browse, next[next.length - 1].id);
		},
		[browse, path, loadEntries, onChange],
	);

	const createFolder = useCallback(async () => {
		const name = newName.trim();
		if (!name || !browse) return;
		setSaving(true);
		setError(null);
		try {
			await createLibraryFolder(browse, currentFolderId, name);
			// Re-list rather than splice: the provider assigns the id, and the folder
			// we want to step into is the one it just created.
			const listed = await listSourceItems(browse, currentFolderId);
			setEntries(listed);
			const made = listed.find((e) => e.type === "folder" && e.name === name);
			if (made) {
				const next = [...path, { id: made.id, name: made.name }];
				setPath(next);
				onChange(destinationFrom(browse, next));
				void loadEntries(browse, made.id);
			}
			setCreating(false);
			setNewName("");
		} catch (e) {
			setError(e instanceof Error ? e.message : t("createFolderFailed"));
		} finally {
			setSaving(false);
		}
	}, [newName, browse, currentFolderId, path, loadEntries, onChange, t]);

	const commit = useCallback(() => {
		if (browse) onChange(destinationFrom(browse, path));
		setOpen(false);
		setBrowse(null);
	}, [browse, path, onChange]);

	const folders = entries.filter((e) => e.type === "folder");
	const isSelectedSource = (src: TreeSource) =>
		value.provider === src.provider && value.sourceId === src.id;

	return (
		<div className="rounded-lg border border-gray-a6 bg-gray-a2">
			{/* Collapsed summary */}
			<button
				type="button"
				onClick={() => {
					// Reset the browser on close so reopening always shows the list that
					// matches the committed destination, not an abandoned drill-down.
					setOpen((v) => {
						if (v) setBrowse(null);
						return !v;
					});
				}}
				disabled={disabled}
				className="w-full flex items-center gap-2 px-3 py-2.5 text-left disabled:opacity-50"
			>
				<span className="text-2">{PROVIDER_ICON[value.provider]}</span>
				<span className="min-w-0 flex-1">
					<span className="block text-10px uppercase tracking-wider text-gray-11">
						{t("saveTo")}
					</span>
					<span className="block text-1 font-medium text-gray-12 truncate">
						{destinationLabel(value)}
					</span>
				</span>
				<span className="text-10px text-gray-11 shrink-0">
					{open ? t("close") : t("change")}
				</span>
			</button>

			{open && (
				<div className="border-t border-gray-a6 p-2 space-y-2">
					{!browse ? (
						<>
							<p className="px-1 text-10px text-gray-11">
								{t("pickHint")}
							</p>

							{sourcesLoading && (
								<p className="px-1 py-2 text-11px text-gray-11">
									{t("loadingLocations")}
								</p>
							)}

							{sources.map((src) => (
								<button
									key={`${src.provider}:${src.id}`}
									type="button"
									onClick={() => openSource(src)}
									className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-md border text-left transition-colors ${
										isSelectedSource(src)
											? "border-red-8/50 bg-red-9/10"
											: "border-gray-a6 bg-gray-a2 hover:border-gray-a7"
									}`}
								>
									<span className="text-2">{PROVIDER_ICON[src.provider]}</span>
									<span className="flex-1 min-w-0 text-1 text-gray-12 truncate">
										{src.name}
									</span>
									{isSelectedSource(src) && (
										<span className="text-9px text-red-11 shrink-0">
											{t("selected")}
										</span>
									)}
									<span className="text-10px text-gray-11 shrink-0">›</span>
								</button>
							))}
						</>
					) : (
						<>
							{/* Breadcrumb */}
							<div className="flex items-center gap-1 flex-wrap px-1">
								<button
									type="button"
									onClick={() => setBrowse(null)}
									className="text-10px text-gray-11 hover:text-gray-11"
								>
									{t("locations")}
								</button>
								{path.map((crumb, i) => (
									<React.Fragment key={`${crumb.id}-${i}`}>
										<span className="text-10px text-gray-11">/</span>
										<button
											type="button"
											onClick={() => goToCrumb(i)}
											className={`text-10px px-1 py-0.5 rounded ${
												i === path.length - 1
													? "text-gray-12 bg-gray-a3"
													: "text-gray-11 hover:text-gray-11"
											}`}
										>
											{crumb.name}
										</button>
									</React.Fragment>
								))}
							</div>

							{entriesLoading ? (
								<p className="px-1 py-2 text-11px text-gray-11">
									{t("loadingFolders")}
								</p>
							) : (
								<div className="space-y-1 max-h-40 overflow-y-auto">
									{folders.map((f) => (
										<button
											key={f.id}
											type="button"
											onClick={() => enterFolder(f)}
											className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-gray-a6 bg-gray-a2 hover:border-gray-a7 text-left"
										>
											<span className="text-1">📂</span>
											<span className="flex-1 min-w-0 text-1 text-gray-12 truncate">
												{f.name}
											</span>
											<span className="text-10px text-gray-11">›</span>
										</button>
									))}
									{folders.length === 0 && (
										<p className="px-1 py-1.5 text-11px text-gray-11">
											{t("noSubfolders")}
										</p>
									)}
								</div>
							)}

							{/* Create folder */}
							{creating ? (
								<div className="flex items-center gap-1.5">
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
										placeholder={t("folderName")}
										className="flex-1 px-2 py-1.5 rounded-md bg-black/40 border border-white/15 text-1 text-white placeholder:text-white/30 outline-none focus:border-white/35"
									/>
									<button
										type="button"
										onClick={() => void createFolder()}
										disabled={!newName.trim() || saving}
										className="px-2 py-1.5 rounded-md bg-gray-a3 hover:bg-gray-a5 disabled:opacity-40 text-11px text-gray-12"
									>
										{saving ? "…" : t("create")}
									</button>
									<button
										type="button"
										onClick={() => {
											setCreating(false);
											setNewName("");
										}}
										className="px-2 py-1.5 rounded-md text-11px text-gray-11 hover:text-gray-12"
									>
										✕
									</button>
								</div>
							) : (
								<button
									type="button"
									onClick={() => setCreating(true)}
									className="w-full px-2.5 py-1.5 rounded-md border border-dashed border-gray-a6 text-11px text-gray-11 hover:text-gray-12 hover:border-gray-a7"
								>
									{t("newFolderHere")}
								</button>
							)}

							<button
								type="button"
								onClick={commit}
								className="w-full px-3 py-2 rounded-md bg-red-9 hover:bg-red-10 text-1 font-semibold text-white"
							>
								{t("useFolder")}
							</button>
						</>
					)}

					{error && (
						<p className="px-1 text-10px text-red-11 leading-relaxed">
							{error}
						</p>
					)}
				</div>
			)}
		</div>
	);
}
