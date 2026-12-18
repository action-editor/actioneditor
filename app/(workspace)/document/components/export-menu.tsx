"use client";

import { useTranslations } from "use-intl";

type Props = {
	disabled?: boolean;
	onExport: (format: "pdf" | "docx" | "pptx") => void;
};

export function ExportMenu({ disabled, onExport }: Props) {
	const t = useTranslations("documentEditor.exportMenu");
	return (
		<div className="document-export-menu" role="group" aria-label={t("label")}>
			<button
				type="button"
				className="document-btn"
				disabled={disabled}
				onClick={() => onExport("pdf")}
			>
				{t("pdf")}
			</button>
			<button
				type="button"
				className="document-btn"
				disabled={disabled}
				onClick={() => onExport("docx")}
			>
				{t("docx")}
			</button>
			<button
				type="button"
				className="document-btn"
				disabled={disabled}
				onClick={() => onExport("pptx")}
			>
				{t("pptx")}
			</button>
		</div>
	);
}
