"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { FileDown, Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useState } from "react";
import { bundleZipName } from "@/lib/source/bundle/format";
import {
	exportLocalSourceBundle,
	type LocalExportInfo,
	localExportInfo,
	saveBlobAs,
} from "../services/local-source-bundle";

function sizeLabel(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * "Export data" for one file on This computer: a zip of its transcript and
 * vision data, with the video itself inside when the box is ticked.
 */
export const LocalSourceExportDialog: React.FC<{
	fileId: string;
	fileName: string;
	onClose: () => void;
}> = ({ fileId, fileName, onClose }) => {
	const t = useTranslations("editorPanelsB.localSourceExportDialog");
	const [info, setInfo] = useState<LocalExportInfo | null>(null);
	const [includeFile, setIncludeFile] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		void localExportInfo(fileId).then((next) => {
			if (!live) return;
			setInfo(next);
			if (!next) setError(t("gone"));
		});
		return () => {
			live = false;
		};
	}, [fileId, t]);

	const nothing = !!info && !info.hasData && !includeFile;
	const holds = info ? (info.hasTranscript && info.hasVision ? "both" : info.hasTranscript ? "transcript" : info.hasVision ? "vision" : "other") : "other";

	const run = async () => {
		setBusy(true);
		setError(null);
		try {
			const { blob, fileName: zipName } = await exportLocalSourceBundle(fileId, { includeFile });
			saveBlobAs(blob, zipName);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("failed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className="max-w-sm p-4 space-y-3">
				<DialogTitle className="text-2 font-bold text-text-primary tracking-tight truncate">{t("title", { name: fileName })}</DialogTitle>
				<p className="text-11px text-text-secondary">
					{info
						? info.hasData
							? t(`holds.${holds}` as never)
							: t("noData")
						: t("reading")}
				</p>
				<label className={`flex items-start gap-2 text-11px ${info?.canIncludeFile ? "text-text-primary cursor-pointer" : "text-text-muted"}`}>
					<input
						type="checkbox"
						className="mt-0.5"
						checked={includeFile}
						disabled={busy || !info?.canIncludeFile}
						onChange={(e) => setIncludeFile(e.target.checked)}
					/>
					<span>
						{info ? t("includeFileSized", { size: sizeLabel(info.size) }) : t("includeFile")}
						<span className="block text-10px text-text-muted">
							{info && !info.canIncludeFile
								? t("tooLarge")
								: t("withoutFile")}
						</span>
					</span>
				</label>
				{info?.hasVision ? (
					<p className="text-10px text-text-muted">{t("visionPrivacy")}</p>
				) : null}
				{error ? <p className="text-10px text-red-11">{error}</p> : null}
				<div className="flex items-center justify-between gap-2 pt-1">
					<span className="text-10px text-text-muted truncate">{bundleZipName(fileName)}</span>
					<div className="flex items-center gap-1.5 shrink-0">
						<button
							type="button"
							disabled={busy}
							onClick={onClose}
							className="px-2.5 py-1.5 rounded-md text-11px text-text-secondary hover:text-text-primary hover:bg-background-tertiary disabled:opacity-60"
						>
							{t("cancel")}
						</button>
						<button
							type="button"
							disabled={busy || !info || nothing}
							onClick={() => void run()}
							className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-primary text-primary-foreground text-11px font-medium hover:bg-primary/90 disabled:opacity-60 disabled:cursor-not-allowed"
						>
							{busy ? <Loader2 size={12} className="animate-spin" /> : <FileDown size={12} />}
							{busy ? t("making") : t("export")}
						</button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
};

export default LocalSourceExportDialog;
