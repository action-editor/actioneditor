"use client";

import { ChevronRight, FolderInput, Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import {
	moveInSource,
	type CloudSourceProvider,
} from "../services/pipeline-source-upload";
import {
	listSourceItems,
	rootFolderId,
	type TreeSource,
} from "./library-source-browse";

export interface MoveFolderOption {
	id: string;
	name: string;
}

/**
 * Move one file into another folder of the same source.
 *
 * A flat `folders` list (project library) uses a select. A live
 * provider opens a small folder browser and confirms "move here". Search hits
 * have no current folder, so they always start that browser at the root.
 */
export function MoveSourceFileButton({
	provider,
	sourceId,
	sourceName,
	fileId,
	fileName,
	currentFolderId,
	folders,
	allowRoot = true,
	onMove,
	onMoved,
}: {
	provider?: CloudSourceProvider;
	sourceId?: string;
	sourceName?: string;
	fileId: string;
	fileName: string;
	currentFolderId?: string | null;
	folders?: MoveFolderOption[];
	allowRoot?: boolean;
	/** Project library and other callers that already know how to move. */
	onMove?: (folderId: string) => Promise<void>;
	/** `renamed` maps old ids and URLs to new ones when the move changed them. */
	onMoved?: (renamed?: Record<string, string>) => void;
}) {
	const t = useTranslations("editorPanelsB.moveSourceFileButton");
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const flat = folders;
	const rootOk = allowRoot;

	const run = async (folderId: string) => {
		if (busy) return;
		if (currentFolderId != null && (currentFolderId || "") === folderId) {
			setOpen(false);
			return;
		}
		setBusy(true);
		setError(null);
		let renamed: Record<string, string> | undefined;
		try {
			if (onMove) {
				await onMove(folderId);
			} else if (provider && sourceId) {
				renamed = (
					await moveInSource({
					provider,
					sourceId,
					fileId,
					fileName,
					folderId,
					currentFolderId: currentFolderId || undefined,
					})
				).renamed;
			} else {
				throw new Error(t("nowhere"));
			}
			setOpen(false);
			onMoved?.(renamed);
		} catch (err) {
			setError(err instanceof Error ? err.message : t("moveFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="relative shrink-0">
			<button
				type="button"
				title={t("moveToFolder")}
				aria-label={t("moveToFolder")}
				disabled={busy}
				onClick={(e) => {
					e.stopPropagation();
					setError(null);
					setOpen((v) => !v);
				}}
				className="p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors disabled:opacity-50"
			>
				{busy ? (
					<Loader2 size={12} className="animate-spin" />
				) : (
					<FolderInput size={12} />
				)}
			</button>
			{open && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: only keeps clicks inside the folder popover from reaching the file row behind it; the folder buttons inside are the controls
				<div
					className="absolute right-0 top-full z-30 mt-1 w-56 rounded-md border border-border bg-background-elevated shadow-lg p-2"
					onClick={(e) => e.stopPropagation()}
				>
					{flat ? (
						<FlatDestinations
							folders={flat}
							allowRoot={rootOk}
							currentFolderId={currentFolderId}
							busy={busy}
							onPick={(id) => void run(id)}
						/>
					) : provider && sourceId ? (
						<FolderBrowser
							provider={provider}
							sourceId={sourceId}
							sourceName={sourceName || "Files"}
							busy={busy}
							onPick={(id) => void run(id)}
						/>
					) : (
						<p className="text-10px text-text-muted">
							{t("noFolders")}
						</p>
					)}
					{error && <p className="mt-1 text-10px text-red-11">{error}</p>}
				</div>
			)}
		</div>
	);
}

function FlatDestinations({
	folders,
	allowRoot,
	currentFolderId,
	busy,
	onPick,
}: {
	folders: MoveFolderOption[];
	allowRoot: boolean;
	currentFolderId?: string | null;
	busy: boolean;
	onPick: (folderId: string) => void;
}) {
	const t = useTranslations("editorPanelsB.moveSourceFileButton");
	const options = folders.filter((f) => f.id !== (currentFolderId ?? ""));
	if (options.length === 0 && !allowRoot) {
		return <p className="text-10px text-text-muted">{t("noOtherFolders")}</p>;
	}
	return (
		<select
			disabled={busy}
			defaultValue=""
			onChange={(e) => {
				const value = e.target.value;
				if (!value) return;
				onPick(value === "__root__" ? "" : value);
			}}
			title={t("moveToFolder")}
			className="w-full bg-background-tertiary border border-border rounded px-1.5 py-1 text-10px text-text-primary"
		>
			<option value="" disabled>
				{t("moveTo")}
			</option>
			{allowRoot && currentFolderId !== null && currentFolderId !== "" ? (
				<option value="__root__">{t("root")}</option>
			) : null}
			{options.map((f) => (
				<option key={f.id} value={f.id}>
					{f.name}
				</option>
			))}
		</select>
	);
}

function FolderBrowser({
	provider,
	sourceId,
	sourceName,
	busy,
	onPick,
}: {
	provider: CloudSourceProvider;
	sourceId: string;
	sourceName: string;
	busy: boolean;
	onPick: (folderId: string) => void;
}) {
	const t = useTranslations("editorPanelsB.moveSourceFileButton");
	const [stack, setStack] = useState<Array<{ id: string; name: string }>>([]);
	const [folders, setFolders] = useState<Array<{ id: string; name: string }>>(
		[],
	);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const folderId =
		stack.length > 0 ? stack[stack.length - 1].id : rootFolderId(provider);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		const source: TreeSource = { provider, id: sourceId, name: sourceName };
		void listSourceItems(source, folderId)
			.then((items) => {
				if (cancelled) return;
				setFolders(
					items
						.filter((item) => item.type === "folder")
						.map((item) => ({ id: item.id, name: item.name })),
				);
			})
			.catch((err) => {
				if (!cancelled) {
					setError(
						err instanceof Error ? err.message : t("openFolderFailed"),
					);
				}
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [provider, sourceId, sourceName, folderId, t]);

	return (
		<div className="space-y-1">
			<div className="flex items-center gap-1 text-10px text-text-muted overflow-x-auto">
				<button
					type="button"
					className="hover:text-text-primary shrink-0"
					onClick={() => setStack([])}
				>
					{t("root")}
				</button>
				{stack.map((crumb, i) => (
					<span key={crumb.id} className="flex items-center gap-1 min-w-0">
						<ChevronRight size={8} className="shrink-0" />
						<button
							type="button"
							className="truncate hover:text-text-primary"
							onClick={() => setStack((prev) => prev.slice(0, i + 1))}
						>
							{crumb.name}
						</button>
					</span>
				))}
			</div>
			{loading ? (
				<p className="text-10px text-text-muted flex items-center gap-1">
					<Loader2 size={10} className="animate-spin" /> {t("opening")}
				</p>
			) : error ? (
				<p className="text-10px text-red-11">{error}</p>
			) : (
				<div className="max-h-32 overflow-y-auto">
					{folders.length === 0 ? (
						<p className="text-10px text-text-muted px-1 py-1">
							{t("noSubfolders")}
						</p>
					) : (
						folders.map((folder) => (
							<button
								key={folder.id}
								type="button"
								onClick={() =>
									setStack((prev) => [
										...prev,
										{ id: folder.id, name: folder.name },
									])
								}
								className="w-full flex items-center gap-1 px-1 py-1 rounded text-left hover:bg-background-tertiary"
							>
								<span className="text-10px text-text-primary truncate flex-1">
									{folder.name}
								</span>
								<ChevronRight size={10} className="text-text-muted shrink-0" />
							</button>
						))
					)}
				</div>
			)}
			<button
				type="button"
				disabled={busy || loading}
				onClick={() => onPick(folderId)}
				className="w-full mt-1 px-2 py-1 rounded bg-primary text-primary-foreground text-10px font-medium disabled:opacity-50"
			>
				{t("moveHere")}
			</button>
		</div>
	);
}
