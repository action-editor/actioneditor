"use client";

/**
 * "Make a video from this deck" beside a .pptx in Sources or My Files.
 * Inside the editor it opens the
 * import dialog on this page; elsewhere it opens the editor with the deck.
 * Nothing for any other file.
 */

import { Presentation } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { canImportPptxSource, type PptxSourceRef, requestPptxImport } from "@/lib/template/pptx-import";

export const PptxToVideoButton: React.FC<{
	file: PptxSourceRef;
	className?: string;
	iconSize?: number;
}> = ({ file, className, iconSize = 12 }) => {
	const t = useTranslations("pptxImport");
	if (!canImportPptxSource(file)) return null;
	return (
		<button
			type="button"
			title={t("sourceButton")}
			aria-label={t("sourceButton")}
			onClick={(e) => {
				e.stopPropagation();
				requestPptxImport({ source: file });
			}}
			className={
				className ??
				"p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0"
			}
		>
			<Presentation size={iconSize} />
		</button>
	);
};

export default PptxToVideoButton;
