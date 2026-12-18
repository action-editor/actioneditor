"use client";

import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
	AlertTriangle,
	Braces,
	Check,
	HardDrive,
	Loader2,
	Pencil,
	X,
} from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import { useShotstackMetadataStore } from "../../stores/shotstack-metadata-store";
import { useMergeDataStore } from "../../stores/merge-data-store";
import { MergeFieldChip } from "../MergeFieldChip";
import {
	LibraryFilePicker,
	type LibraryPickedFile,
} from "../LibraryFilePicker";
import {
	importPickedLibraryFile,
	setClipLibraryFallback,
	type FootageKind,
} from "../../services/library-footage-fallback";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import { toast } from "../../stores/notification-store";
import {
	MergeKeyRenameError,
	describeRename,
	renameMergeFieldEverywhere,
} from "../../services/rename-merge-field";

/**
 * "Make this a merge field" — the switch that turns an authored value into a
 * column of the Merge Data table.
 *
 * Nobody should have to type `{{ FIRST_NAME }}`: the token is storage. Turning
 * this on keeps whatever the clip already shows as the field's **fallback**, so
 * the canvas does not go blank and a row with an empty cell renders the layout
 * the author actually built.
 */
export const MergeFieldSection: React.FC<{ clipId: string }> = ({ clipId }) => {
	const t = useTranslations("inspector.mergeField");
	const project = useProjectStore((s) => s.project);
	const getClipMergeInfo = useProjectStore((s) => s.getClipMergeInfo);
	const bindClipMergeField = useProjectStore((s) => s.bindClipMergeField);
	const unbindClipMergeField = useProjectStore((s) => s.unbindClipMergeField);
	const renameClipMergeKeys = useProjectStore((s) => s.renameClipMergeKeys);

	const addMergeEntry = useShotstackMetadataStore((s) => s.addMergeEntry);
	const renameMergeEntry = useShotstackMetadataStore((s) => s.renameMergeEntry);
	const mergeEntries = useShotstackMetadataStore((s) => s.metadata.merge);

	const knownColumns = useMergeDataStore((s) => s.columns());
	const addColumn = useMergeDataStore((s) => s.addColumn);
	// Where this editor is, so a rename can reach the pipeline's other ratios.
	const pipelineId = useMergeDataStore((s) => s.pipelineId);
	const templateId = useMergeDataStore((s) => s.templateId);

	const info = useMemo(
		() => getClipMergeInfo(clipId),
		// `modifiedAt` is the store's change beacon; merge entries hold the fallback.
		[clipId, getClipMergeInfo, project.modifiedAt, mergeEntries],
	);

	const [draft, setDraft] = useState("");
	const [renaming, setRenaming] = useState(false);
	const [renameDraft, setRenameDraft] = useState("");
	const [renameBusy, setRenameBusy] = useState(false);
	const [fallbackPickerOpen, setFallbackPickerOpen] = useState(false);
	const [fallbackBusy, setFallbackBusy] = useState(false);

	const swapClipMedia = useProjectStore((s) => s.swapClipMedia);
	const mediaKind: FootageKind | null =
		info?.kind === "video" || info?.kind === "image" || info?.kind === "audio"
			? info.kind
			: null;

	const pickFallback = useCallback(
		async (files: LibraryPickedFile[]) => {
			const file = files[0];
			if (!file || !mediaKind) return;
			setFallbackBusy(true);
			try {
				const mediaId = await importPickedLibraryFile(file);
				if (!mediaId) throw new Error(t("couldNotImport"));
				swapClipMedia(clipId, mediaId);
				setClipLibraryFallback(clipId, mediaKind, file.url);
				toast.success(t("defaultUpdatedTitle"), t("defaultUpdatedBody"));
			} catch (err) {
				toast.error(
					t("couldNotSetDefault"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				setFallbackBusy(false);
				setFallbackPickerOpen(false);
			}
		},
		[clipId, mediaKind, swapClipMedia, t],
	);

	useEffect(() => {
		setRenaming(false);
		setDraft("");
	}, [clipId]);

	const boundKey = info?.key ?? null;
	const suggestions = knownColumns.filter((c) => c !== boundKey);

	const bind = useCallback(
		(rawKey: string) => {
			const key = normalizeMergeKey(rawKey);
			if (!key) return;
			const result = bindClipMergeField(clipId, key);
			if (!result) {
				toast.error(t("couldNotBind"));
				return;
			}
			// The clip's own value is now the token, so the content it used to show
			// only survives as this entry's fallback.
			addMergeEntry({
				find: key,
				replace: result.fallback,
				type: result.kind,
			});
			// A brand-new name becomes an empty column right away, so the table shows
			// what the template is now asking for.
			addColumn(key);
			setDraft("");
			toast.success(
				t("boundTo", { key }),
				result.fallback ? t("boundWithFallback") : t("boundWithoutFallback"),
			);
		},
		[bindClipMergeField, clipId, addMergeEntry, addColumn, t],
	);

	const unbind = useCallback(() => {
		const result = unbindClipMergeField(clipId);
		if (!result) {
			toast.error(t("couldNotUnbind"));
			return;
		}
		// The merge entry and the column stay: other clips (and the other ratio
		// templates) may still use this key, and the column keeps its cells so an
		// import is not destroyed. Merge Data greys it out when nothing binds it.
		toast.success(t("removedTitle"), t("removedBody"));
	}, [unbindClipMergeField, clipId, t]);

	const commitRename = useCallback(async () => {
		if (!boundKey) return;
		const to = normalizeMergeKey(renameDraft);
		if (!to || to === boundKey) {
			setRenaming(false);
			return;
		}
		setRenameBusy(true);
		try {
			// Everywhere means everywhere: this template's clips and merge entry, the
			// table's column and cells, *and* the pipeline's other ratio templates.
			// Renaming only the open file would leave the 16:9 layout pointing at a
			// column that no longer exists.
			const result = await renameMergeFieldEverywhere({
				from: boundKey,
				to,
				pipelineId,
				openTemplateId: templateId,
			});
			setRenaming(false);
			if (result.failures.length > 0) {
				toast.error(
					t("renamedWithProblems", { key: to }),
					t("couldNotUpdate", { failures: result.failures.join("; ") }),
				);
			} else {
				toast.success(t("renamedTo", { key: to }), describeRename(result));
			}
		} catch (err) {
			if (err instanceof MergeKeyRenameError) {
				toast.error(t("cannotRename"), err.message);
			} else {
				toast.error(
					t("renameFailed"),
					err instanceof Error ? err.message : String(err),
				);
			}
		} finally {
			setRenameBusy(false);
		}
	}, [boundKey, renameDraft, pipelineId, templateId, t]);

	// A clip type with no substitutable content (a 3D model) has nothing to bind.
	if (!info) return null;

	return (
		<>
		<div data-tour="merge-field" className="space-y-1.5 pt-1 border-t border-border">
			<span className="flex items-center gap-1 text-10px text-text-secondary">
				<Braces size={11} className="text-amber-11" /> {t("heading")}
			</span>

			{boundKey ? (
				<div className="space-y-1.5">
					<div className="flex items-center gap-1.5">
						<MergeFieldChip mergeKey={boundKey} size="sm" />
						{!renaming && (
							<>
								<button
									type="button"
									onClick={() => {
										setRenameDraft(boundKey);
										setRenaming(true);
									}}
									title={t("renameEverywhereTitle")}
									className="p-1 rounded text-text-muted hover:text-text-primary transition-colors"
								>
									<Pencil size={11} />
								</button>
								<button
									type="button"
									onClick={unbind}
									title={t("unbindTitle")}
									className="p-1 rounded text-text-muted hover:text-red-11 transition-colors"
								>
									<X size={12} />
								</button>
							</>
						)}
					</div>

					{renaming ? (
						<div className="space-y-1">
							<div className="flex items-center gap-1.5">
								<input
									type="text"
									value={renameDraft}
									autoFocus
									disabled={renameBusy}
									onChange={(e) => setRenameDraft(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter") {
											e.preventDefault();
											void commitRename();
										}
										if (e.key === "Escape") setRenaming(false);
									}}
									className="flex-1 text-10px font-mono bg-background-tertiary border border-border rounded-lg px-2 py-1.5 text-text-primary focus:outline-none focus:border-primary transition-colors disabled:opacity-60"
								/>
								<button
									type="button"
									onClick={() => void commitRename()}
									disabled={renameBusy}
									title={t("renameEverywhere")}
									className="p-1.5 rounded-lg border border-border bg-background-tertiary text-text-secondary hover:text-text-primary transition-colors disabled:opacity-60"
								>
									{renameBusy ? (
										<Loader2 size={11} className="animate-spin" />
									) : (
										<Check size={11} />
									)}
								</button>
							</div>
							<p className="text-9px text-text-muted leading-tight">
								{t("renameHint")}
							</p>
						</div>
					) : (
						<p className="text-9px text-text-muted leading-tight">
							{t.rich("fillsFrom", {
								key: boundKey,
								mono: (chunks) => <span className="font-mono">{chunks}</span>,
							})}
						</p>
					)}

					<div className="text-9px text-text-muted leading-tight">
						{t("fallback")}{" "}
						{info.fallback ? (
							<span className="font-mono text-text-secondary break-all">
								{info.fallback.length > 60
									? `${info.fallback.slice(0, 57)}…`
									: info.fallback}
							</span>
						) : (
							<span className="inline-flex items-center gap-1 text-amber-11">
								<AlertTriangle size={9} /> {t("noFallback")}
							</span>
						)}
					</div>
					{mediaKind ? (
						<button
							type="button"
							disabled={fallbackBusy}
							onClick={() => setFallbackPickerOpen(true)}
							className="w-full inline-flex items-center justify-center gap-1.5 text-10px px-2 py-1.5 rounded-lg border border-dashed border-border text-text-secondary hover:text-text-primary hover:border-primary/50 disabled:opacity-50"
						>
							{fallbackBusy ? (
								<Loader2 size={11} className="animate-spin" />
							) : (
								<HardDrive size={11} />
							)}
							{info.fallback
								? t("replaceDefault")
								: t("chooseDefault")}
						</button>
					) : null}
				</div>
			) : (
				<>
					<p className="text-9px text-text-muted leading-tight">
						{t("fillThis", { kind: info.kind })}
					</p>
					{mediaKind ? (
						<button
							type="button"
							disabled={fallbackBusy}
							onClick={() => setFallbackPickerOpen(true)}
							className="w-full inline-flex items-center justify-center gap-1.5 text-10px px-2 py-1.5 rounded-lg border border-dashed border-border text-text-secondary hover:text-text-primary hover:border-primary/50 disabled:opacity-50"
						>
							{fallbackBusy ? (
								<Loader2 size={11} className="animate-spin" />
							) : (
								<HardDrive size={11} />
							)}
							{t("chooseDefault")}
						</button>
					) : null}
					{suggestions.length > 0 && (
						<div className="flex flex-wrap gap-1">
							{suggestions.slice(0, 8).map((col) => (
								<button
									key={col}
									type="button"
									onClick={() => bind(col)}
									className="px-1.5 py-0.5 text-9px font-mono rounded border border-border bg-background-tertiary text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
								>
									{col}
								</button>
							))}
						</div>
					)}
					<div className="flex items-center gap-1.5">
						<input
							type="text"
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									bind(draft);
								}
							}}
							placeholder={info.kind === "text" ? "First Name" : "CLIP_SRC"}
							className="flex-1 text-10px font-mono bg-background-tertiary border border-border rounded-lg px-2 py-1.5 text-text-primary focus:outline-none focus:border-primary transition-colors"
						/>
						<button
							type="button"
							onClick={() => bind(draft)}
							disabled={!normalizeMergeKey(draft)}
							className="px-2 py-1.5 text-10px font-medium rounded-lg border border-border bg-background-tertiary text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
						>
							{t("useField")}
						</button>
					</div>
				</>
			)}
		</div>
		{fallbackPickerOpen && mediaKind ? (
			<LibraryFilePicker
				title={t("defaultPickerTitle", { kind: mediaKind })}
				accept={[mediaKind]}
				multiple={false}
				onClose={() => setFallbackPickerOpen(false)}
				onPick={pickFallback}
			/>
		) : null}
		</>
	);
};

export default MergeFieldSection;
