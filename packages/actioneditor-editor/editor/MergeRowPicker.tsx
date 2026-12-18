"use client";

/**
 * MergeRowPicker — load one Merge Data row into the canvas.
 *
 * It lives on the open template tab. The menu is portaled to the document so
 * the tab strip, which scrolls sideways, does not grow a vertical scrollbar
 * when the list opens.
 *
 * It is a preview. Save writes tokens, fallbacks and timing policy — never this
 * row's name or URLs — so switching rows or clearing puts the authored template
 * back exactly as it was.
 */

import { ChevronDown, Eye, EyeOff, Loader2, Plus } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { mergeRowValues } from "@/lib/bulk-generate/merge-data";
import { useMergeDataStore } from "../stores/merge-data-store";
import { toast } from "../stores/notification-store";
import { clearRowPreviewCache } from "./generate/row-preview";
import { getEditorHost } from "@/packages/editor-host";
import {
	ensureMergeRowsLoaded,
	persistMergeRows,
	previewMergeRow,
} from "./merge-row-actions";

function rowLabel(
	values: Record<string, string>,
	index: number,
	fallback: (n: number) => string,
): string {
	return values.TITLE || values.FIRST_NAME || fallback(index + 1);
}

export const MergeRowPicker: React.FC<{
	pipelineId?: string | null;
	groupId?: string | null;
}> = ({ pipelineId, groupId }) => {
	const t = useTranslations("pipelineGenerate.mergeRowPicker");
	const rowFallback = (n: number) => t("rowNumber", { n });
	const rows = useMergeDataStore((s) => s.data.rows);
	const columns = useMergeDataStore((s) => s.columns());
	const loadedRowId = useMergeDataStore((s) => s.loadedRowId);
	const addRow = useMergeDataStore((s) => s.addRow);
	const setCell = useMergeDataStore((s) => s.setCell);
	const getRow = useMergeDataStore((s) => s.getRow);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [adding, setAdding] = useState(false);
	const [draft, setDraft] = useState<Record<string, string>>({});
	const buttonRef = useRef<HTMLButtonElement>(null);
	const hydratedGroup = useRef<string | null>(null);
	const [menuBox, setMenuBox] = useState<{ top: number; left: number } | null>(
		null,
	);

	useEffect(() => clearRowPreviewCache, []);

	useEffect(() => {
		if (!getEditorHost().libraries.account || !pipelineId || !groupId) return;
		if (hydratedGroup.current === groupId) return;
		hydratedGroup.current = groupId;
		if (useMergeDataStore.getState().data.rows.length > 0) return;
		void ensureMergeRowsLoaded({ pipelineId, groupId });
	}, [pipelineId, groupId]);

	const placeMenu = useCallback(() => {
		const el = buttonRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		setMenuBox({ top: rect.bottom + 4, left: rect.left });
	}, []);

	useLayoutEffect(() => {
		if (!open) return;
		placeMenu();
		const onScroll = () => placeMenu();
		window.addEventListener("scroll", onScroll, true);
		window.addEventListener("resize", onScroll);
		return () => {
			window.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("resize", onScroll);
		};
	}, [open, placeMenu]);

	useEffect(() => {
		if (!open) return;
		const onDown = (event: MouseEvent) => {
			const target = event.target as Node;
			if (buttonRef.current?.contains(target)) return;
			const menu = document.getElementById("merge-row-picker-menu");
			if (menu?.contains(target)) return;
			setOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		return () => document.removeEventListener("mousedown", onDown);
	}, [open]);

	const apply = useCallback(
		async (rowId: string | null) => {
			setOpen(false);
			setBusy(true);
			try {
				const row = rowId ? getRow(rowId) : null;
				await previewMergeRow(row);
				if (!rowId) return;
			} catch (err) {
				toast.error(
					t("loadFailed"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				setBusy(false);
			}
		},
		[getRow, t],
	);

	const saveDraft = useCallback(async () => {
		if (!getEditorHost().storage.account || !pipelineId || !groupId) {
			toast.error(
				t("notOnGroup"),
				t("notOnGroupHint"),
			);
			return;
		}
		setBusy(true);
		try {
			const row = addRow();
			for (const [key, value] of Object.entries(draft)) {
				if (value.trim()) setCell(row.id, key, value);
			}
			const data = useMergeDataStore.getState().data;
			await persistMergeRows({ pipelineId, groupId, data });
			setDraft({});
			setAdding(false);
			await previewMergeRow(useMergeDataStore.getState().getRow(row.id));
			setOpen(false);
		} catch (err) {
			toast.error(
				t("addFailed"),
				err instanceof Error ? err.message : String(err),
			);
		} finally {
			setBusy(false);
		}
	}, [addRow, draft, groupId, pipelineId, setCell, t]);

	if (rows.length === 0 && !groupId) return null;

	const loadedIndex = rows.findIndex((r) => r.id === loadedRowId);
	const loaded = loadedIndex >= 0 ? rows[loadedIndex] : null;
	const isForked = Object.keys(loaded?.templatesByRatio ?? {}).length > 0;
	const fields = columns.length > 0 ? columns : ["TITLE"];

	const menu =
		open && menuBox
			? createPortal(
					<div
						id="merge-row-picker-menu"
						className="openreel-editor fixed z-(--layer-picker) w-72 max-h-80 overflow-y-auto rounded-md border border-border bg-background-secondary shadow-xl"
						style={{ top: menuBox.top, left: menuBox.left, zIndex: "var(--layer-picker)" }}
					>
						{loaded && (
							<button
								type="button"
								disabled={busy}
								onClick={async () => {
									setBusy(true);
									try {
										const { prepareSaveOntoRowFork } = await import(
											"./save-as-row-fork"
										);
										const { forkId } = await prepareSaveOntoRowFork();
										const w = window as unknown as Record<string, unknown>;
										const hostSave = w.__mediaEditorHostSave as
											| ((arg?: { targetTemplateId?: string }) => Promise<void>)
											| undefined;
										await hostSave?.({ targetTemplateId: forkId });
										setOpen(false);
									} catch (err) {
										toast.error(
											t("saveAsRowFailed"),
											err instanceof Error ? err.message : String(err),
										);
									} finally {
										setBusy(false);
									}
								}}
								className="w-full border-b border-border px-2.5 py-1.5 text-left text-10px font-medium text-amber-12 hover:bg-amber-10/15"
							>
								{t("saveAsRow")}
							</button>
						)}
						<button
							type="button"
							onClick={() => void apply(null)}
							className="w-full border-b border-border px-2.5 py-1.5 text-left text-10px font-medium text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
						>
							{t.rich("noRow", {
								code: (chunks) => <span className="font-mono">{chunks}</span>,
							})}
						</button>
						{rows.map((row, index) => {
							const values = mergeRowValues(row);
							const entries = Object.entries(values).filter(([, v]) =>
								v.trim(),
							);
							return (
								<button
									key={row.id}
									type="button"
									onClick={() => void apply(row.id)}
									className={`flex w-full flex-col gap-0.5 px-2.5 py-1.5 text-left text-10px transition-colors ${
										row.id === loadedRowId
											? "bg-primary/10 text-primary"
											: "text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
									} ${row.ignored ? "opacity-50" : ""}`}
								>
									<span className="flex w-full items-center gap-1.5">
										<span className="w-4 shrink-0 font-mono text-text-muted">
											{index + 1}
										</span>
										<span className="min-w-0 flex-1 truncate font-medium">
											{rowLabel(values, index, rowFallback)}
										</span>
										{row.ignored && (
											<span className="shrink-0 text-8px uppercase text-amber-11">
												{t("skipped")}
											</span>
										)}
									</span>
									{entries.length > 0 && (
										<span className="pl-5 text-9px leading-snug text-text-muted">
											{entries.map(([key, value]) => (
												<span key={key} className="block truncate">
													<span className="font-mono">{key}</span>
													{": "}
													{value}
												</span>
											))}
										</span>
									)}
								</button>
							);
						})}
						<div className="border-t border-border p-2">
							{adding ? (
								<div className="flex flex-col gap-1">
									{fields.map((key) => (
										<label key={key} className="flex flex-col gap-0.5">
											<span className="font-mono text-9px text-text-muted">
												{key}
											</span>
											<input
												value={draft[key] ?? ""}
												onChange={(e) =>
													setDraft((cur) => ({ ...cur, [key]: e.target.value }))
												}
												className="rounded border border-border bg-background px-1.5 py-0.5 text-10px text-text-primary"
											/>
										</label>
									))}
									<button
										type="button"
										disabled={busy}
										onClick={() => void saveDraft()}
										className="mt-1 rounded bg-primary/15 px-2 py-1 text-10px font-medium text-primary hover:bg-primary/25 disabled:opacity-50"
									>
										{t("addValues")}
									</button>
								</div>
							) : (
								<button
									type="button"
									onClick={() => setAdding(true)}
									className="flex w-full items-center gap-1 text-10px font-medium text-text-secondary hover:text-text-primary"
								>
									<Plus size={11} />
									{t("newValues")}
								</button>
							)}
						</div>
					</div>,
					document.body,
				)
			: null;

	return (
		<div
			data-tour="merge-row-picker"
			className="relative shrink-0 flex items-center gap-1"
		>
			<button
				ref={buttonRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				disabled={busy}
				title={
					loaded
						? t("previewingTitle")
						: t("previewTitle")
				}
				className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-10px font-medium transition-colors disabled:opacity-60 ${
					loaded
						? "bg-primary/15 text-primary ring-1 ring-primary/40"
						: "text-text-muted hover:text-text-primary hover:bg-background-tertiary"
				}`}
			>
				{busy ? (
					<Loader2 size={11} className="animate-spin" />
				) : loaded ? (
					<Eye size={11} />
				) : (
					<EyeOff size={11} />
				)}
				<span className="max-w-ui-88 truncate">
					{loaded ? rowLabel(mergeRowValues(loaded), loadedIndex, rowFallback) : t("row")}
				</span>
				<ChevronDown size={10} className={open ? "rotate-180" : ""} />
			</button>
			{loaded && isForked && (
				<button
					type="button"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						try {
							const { unforkLoadedRow } = await import("./save-as-row-fork");
							await unforkLoadedRow();
							toast.info(
								t("usingPipelineTemplate"),
								t("forkStays"),
							);
						} catch (err) {
							if (err instanceof Error && err.message === "Cancelled") return;
							toast.error(
								t("unforkFailed"),
								err instanceof Error ? err.message : String(err),
							);
						} finally {
							setBusy(false);
						}
					}}
					className="px-1 py-0.5 rounded text-9px font-medium text-text-muted hover:text-text-primary disabled:opacity-50"
					title={t("usePipelineTemplate")}
				>
					{t("master")}
				</button>
			)}
			{menu}
		</div>
	);
};

export default MergeRowPicker;
