"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { FileDown, Loader2 } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { bundleZipName } from "@/lib/source/bundle/format";
import { type CloudExportFile, cloudCanIncludeFile, exportCloudSourceBundle } from "../services/cloud-source-bundle";
import { saveBlobAs } from "../services/local-source-bundle";

/** The export's steps; each has a `step.<id>` message. */
const STEPS = new Set([
	"file",
	"transcript",
	"cards",
	"speakers",
	"faces",
	"appearance",
	"objects",
	"text",
	"tags",
	"moments",
	"turns",
	"matches",
	"video",
	"zip",
]);

function sizeLabel(bytes: number): string {
	if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
	return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * "Export data" for one file kept in the cloud: a zip of its transcript,
 * vision data, cards and clip ideas, with the video inside when the box is
 * ticked. The same format as a file on This computer.
 */
export const CloudSourceExportDialog: React.FC<{
	file: CloudExportFile;
	onClose: () => void;
}> = ({ file, onClose }) => {
	const t = useTranslations("editorPanelsA.cloudSourceExportDialog");
	const [includeFile, setIncludeFile] = useState(false);
	const [busy, setBusy] = useState(false);
	const [step, setStep] = useState("");
	const [error, setError] = useState<string | null>(null);
	const canInclude = cloudCanIncludeFile(file);

	const run = async () => {
		setBusy(true);
		setError(null);
		try {
			const { blob, fileName } = await exportCloudSourceBundle(file, { includeFile, onStep: setStep });
			saveBlobAs(blob, fileName);
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("exportFailed"));
		} finally {
			setBusy(false);
			setStep("");
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent className="max-w-sm p-4 space-y-3">
				<DialogTitle className="text-2 font-bold text-text-primary tracking-tight truncate">{t("title", { name: file.name })}</DialogTitle>
				<p className="text-11px text-text-secondary">{t("intro")}</p>
				<label className={`flex items-start gap-2 text-11px ${canInclude ? "text-text-primary cursor-pointer" : "text-text-muted"}`}>
					<input
						type="checkbox"
						className="mt-0.5"
						checked={includeFile}
						disabled={busy || !canInclude}
						onChange={(e) => setIncludeFile(e.target.checked)}
					/>
					<span>
						{file.size ? t("includeVideoSized", { size: sizeLabel(file.size) }) : t("includeVideo")}
						<span className="block text-10px text-text-muted">
							{canInclude ? t("dataOnlyHint") : t("cannotIncludeHint")}
						</span>
					</span>
				</label>
				<p className="text-10px text-text-muted">{t("facesWarning")}</p>
				{error ? <p className="text-10px text-red-11">{error}</p> : null}
				<div className="flex items-center justify-between gap-2 pt-1">
					<span className="text-10px text-text-muted truncate">{busy ? (STEPS.has(step) ? t(`step.${step}` as never) : t("working")) : bundleZipName(file.name)}</span>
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
							disabled={busy}
							onClick={() => void run()}
							className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-primary text-primary-foreground text-11px font-medium hover:bg-primary/90 disabled:opacity-60 disabled:cursor-not-allowed"
						>
							{busy ? <Loader2 size={12} className="animate-spin" /> : <FileDown size={12} />}
							{busy ? t("exporting") : t("export")}
						</button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
};

export default CloudSourceExportDialog;
