import type { ExportPageSizePreset } from "./types";

/** Dimensions in PDF points (1/72 in). */
export function resolveExportPageSizePt(
	preset: ExportPageSizePreset = "letter",
	orientation: "portrait" | "landscape" = "portrait",
): { widthPt: number; heightPt: number } {
	const base: Record<ExportPageSizePreset, { widthPt: number; heightPt: number }> =
		{
			letter: { widthPt: 612, heightPt: 792 },
			a4: { widthPt: 595.28, heightPt: 841.89 },
			legal: { widthPt: 612, heightPt: 1008 },
			widescreen: { widthPt: 960, heightPt: 540 }, // 13.3×7.5 in-ish slide
		};
	const size = base[preset] ?? base.letter;
	if (orientation === "landscape" && preset !== "widescreen") {
		return { widthPt: size.heightPt, heightPt: size.widthPt };
	}
	return size;
}

/** Inches for pptxgenjs layouts. */
export function resolveExportPageSizeIn(
	preset: ExportPageSizePreset = "letter",
	orientation: "portrait" | "landscape" = "portrait",
): { widthIn: number; heightIn: number } {
	const pt = resolveExportPageSizePt(preset, orientation);
	return { widthIn: pt.widthPt / 72, heightIn: pt.heightPt / 72 };
}
