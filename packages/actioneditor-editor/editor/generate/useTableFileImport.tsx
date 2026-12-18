"use client";

/**
 * Pick a CSV, TSV or Excel file for Merge Data. Reads the file
 * (lib/bulk-generate/read-table.ts), asks which sheet when a workbook has more
 * than one with rows, and hands back the table plus the import's name. Shared
 * by the Merge Data table and the merge-fields modal, so both take the same
 * files. FromSourcesButton offers the same import from a spreadsheet already
 * in the pipeline's Sources.
 */

import { useTranslations } from "use-intl";
import { Database, Loader2 } from "lucide-react";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@actioneditor/ui";
import {
	readTableFile,
	type TableFile,
	type TableSheet,
	tableImportName,
	tableKindOf,
} from "@/lib/bulk-generate/read-table";
import { fetchSourceFileBlob, type SourceFileRef } from "../../services/source-file-blob";

export { TABLE_FILE_ACCEPT } from "@/lib/bulk-generate/read-table";

export type PickedTable = {
	table: TableSheet;
	/** The import's name: the file, plus the sheet when there was a choice. */
	name: string;
	/** Rows hidden in Excel and left out; worth telling the person. */
	hiddenRows: number;
};

type Pending = { file: TableFile; resolve: (picked: PickedTable | null) => void };

export function useTableFileImport(): {
	/** The table to import; "empty" when the file had no rows; null when the person closed the sheet chooser. */
	readPicked: (file: File) => Promise<PickedTable | "empty" | null>;
	/** Render this once; it is the sheet chooser, shown only while one is asked. */
	sheetChooser: React.ReactNode;
} {
	const t = useTranslations("pipelineGenerate.mergeDataTable");
	const [pending, setPending] = useState<Pending | null>(null);
	const pendingRef = useRef<Pending | null>(null);

	const finish = useCallback((picked: PickedTable | null) => {
		const p = pendingRef.current;
		pendingRef.current = null;
		setPending(null);
		p?.resolve(picked);
	}, []);

	const readPicked = useCallback(async (file: File): Promise<PickedTable | "empty" | null> => {
		const read = await readTableFile(file);
		const pick = (sheet: TableSheet): PickedTable => ({
			table: sheet,
			name: tableImportName(read, sheet),
			hiddenRows: sheet.hiddenRows,
		});
		if (read.sheets.length === 0) return "empty";
		if (read.sheets.length === 1) return pick(read.sheets[0]!);
		// A chooser still open from an earlier file gives way to this one.
		pendingRef.current?.resolve(null);
		return new Promise<PickedTable | null>((resolve) => {
			const next: Pending = {
				file: read,
				resolve: (picked) => resolve(picked),
			};
			pendingRef.current = next;
			setPending(next);
		});
	}, []);

	const sheetChooser = (
		<Dialog
			open={pending !== null}
			onOpenChange={(open) => {
				if (!open) finish(null);
			}}
		>
			<DialogContent className="sm:max-w-sm bg-background">
				<DialogHeader>
					<DialogTitle>{t("sheetPickTitle")}</DialogTitle>
					<DialogDescription>
						{t("sheetPickHint", { file: pending?.file.baseName ?? "" })}
					</DialogDescription>
				</DialogHeader>
				<ul className="space-y-1">
					{pending?.file.sheets.map((sheet) => (
						<li key={sheet.name}>
							<button
								type="button"
								onClick={() =>
									finish({
										table: sheet,
										name: tableImportName(pending.file, sheet),
										hiddenRows: sheet.hiddenRows,
									})
								}
								className="w-full flex items-center justify-between gap-2 rounded border border-border bg-background-secondary px-2.5 py-1.5 text-left text-xs text-text-primary hover:border-primary/50 transition-colors"
							>
								<span className="truncate font-medium">{sheet.name}</span>
								<span className="shrink-0 text-10px text-text-muted">
									{t("sheetPickRows", { count: sheet.rows.length })}
								</span>
							</button>
						</li>
					))}
				</ul>
			</DialogContent>
		</Dialog>
	);

	return { readPicked, sheetChooser };
}

/** A pipeline source file Merge Data can import: a spreadsheet, CSV or TSV. */
export type MergeSourceFile = SourceFileRef & { name: string };

/** The pipeline's sources that hold a table. */
export function tableSourceFiles(files: readonly MergeSourceFile[]): MergeSourceFile[] {
	return files.filter((f) => tableKindOf(f.name, f.contentType) !== null);
}

/**
 * "From Sources": import a spreadsheet already in the pipeline's Sources, the
 * same way the file picker imports one from this computer. Shows nothing when
 * no source holds a table.
 */
export const FromSourcesButton: React.FC<{
	sources: readonly MergeSourceFile[];
	/** Read the file as the Import button's picker would hand it over. */
	onFile: (file: File) => Promise<void> | void;
	disabled?: boolean;
	className: string;
}> = ({ sources, onFile, disabled, className }) => {
	const t = useTranslations("pipelineGenerate.mergeDataTable");
	const tables = useMemo(() => tableSourceFiles(sources), [sources]);
	const [open, setOpen] = useState(false);
	const [reading, setReading] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	if (tables.length === 0) return null;

	const pick = async (ref: MergeSourceFile) => {
		setReading(ref.fileId);
		setError(null);
		try {
			const blob = await fetchSourceFileBlob(ref);
			if (!blob) {
				setError(t("fromSourcesUnreachable", { file: ref.name }));
				return;
			}
			setOpen(false);
			await onFile(new File([blob], ref.name, { type: ref.contentType || blob.type }));
		} catch (err) {
			setError(err instanceof Error ? err.message : t("fromSourcesUnreachable", { file: ref.name }));
		} finally {
			setReading(null);
		}
	};

	return (
		<>
			<button
				type="button"
				disabled={disabled}
				onClick={() => {
					setError(null);
					setOpen(true);
				}}
				className={className}
				title={t("fromSourcesTitle")}
			>
				<Database className="w-2.5 h-2.5" /> {t("fromSources")}
			</button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="sm:max-w-sm bg-background">
					<DialogHeader>
						<DialogTitle>{t("fromSourcesPickTitle")}</DialogTitle>
						<DialogDescription>{t("fromSourcesPickHint")}</DialogDescription>
					</DialogHeader>
					<ul className="space-y-1">
						{tables.map((ref) => (
							<li key={`${ref.provider ?? ""}:${ref.fileId}`}>
								<button
									type="button"
									disabled={reading !== null}
									onClick={() => void pick(ref)}
									className="w-full flex items-center justify-between gap-2 rounded border border-border bg-background-secondary px-2.5 py-1.5 text-left text-xs text-text-primary hover:border-primary/50 transition-colors disabled:opacity-60"
								>
									<span className="truncate font-medium">{ref.name}</span>
									{reading === ref.fileId ? (
										<Loader2 className="h-3 w-3 shrink-0 animate-spin text-text-muted" aria-label={t("fromSourcesReading")} />
									) : null}
								</button>
							</li>
						))}
					</ul>
					{error ? (
						<p role="alert" className="text-10px text-red-11">
							{error}
						</p>
					) : null}
				</DialogContent>
			</Dialog>
		</>
	);
};
