import type {
	CustomSizeUnit,
	DocumentPageSize,
	PageOrientation,
	PageSizePresetName,
} from "./types";

/** PDF point sizes (1/72 in) for portrait presets. */
export const PRESET_SIZES_PT: Record<
	PageSizePresetName,
	{ widthPt: number; heightPt: number; label: string }
> = {
	letter: { widthPt: 612, heightPt: 792, label: "Letter (8.5×11 in)" },
	a4: { widthPt: 595.28, heightPt: 841.89, label: "A4 (210×297 mm)" },
	legal: { widthPt: 612, heightPt: 1008, label: "Legal (8.5×14 in)" },
	tabloid: { widthPt: 792, heightPt: 1224, label: "Tabloid (11×17 in)" },
	a3: { widthPt: 841.89, heightPt: 1190.55, label: "A3 (297×420 mm)" },
	a5: { widthPt: 419.53, heightPt: 595.28, label: "A5 (148×210 mm)" },
};

export const PRESET_ORDER: PageSizePresetName[] = [
	"letter",
	"a4",
	"legal",
	"tabloid",
	"a3",
	"a5",
];

const PT_PER_IN = 72;
const MM_PER_IN = 25.4;

export function toPoints(value: number, unit: CustomSizeUnit): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	switch (unit) {
		case "pt":
			return value;
		case "in":
			return value * PT_PER_IN;
		case "mm":
			return (value / MM_PER_IN) * PT_PER_IN;
		default:
			return value;
	}
}

export function fromPoints(pt: number, unit: CustomSizeUnit): number {
	switch (unit) {
		case "pt":
			return pt;
		case "in":
			return pt / PT_PER_IN;
		case "mm":
			return (pt / PT_PER_IN) * MM_PER_IN;
		default:
			return pt;
	}
}

export function resolvePageSizePt(size: DocumentPageSize): {
	widthPt: number;
	heightPt: number;
} {
	if (size.kind === "custom") {
		return {
			widthPt: Math.max(1, size.widthPt),
			heightPt: Math.max(1, size.heightPt),
		};
	}
	const base = PRESET_SIZES_PT[size.name];
	if (size.orientation === "landscape") {
		return { widthPt: base.heightPt, heightPt: base.widthPt };
	}
	return { widthPt: base.widthPt, heightPt: base.heightPt };
}

export function defaultPageSize(): DocumentPageSize {
	return { kind: "preset", name: "letter", orientation: "portrait" };
}

export function formatPageSizeLabel(size: DocumentPageSize): string {
	const { widthPt, heightPt } = resolvePageSizePt(size);
	if (size.kind === "preset") {
		const label = PRESET_SIZES_PT[size.name].label;
		return size.orientation === "landscape" ? `${label} · landscape` : label;
	}
	const w = fromPoints(widthPt, size.unit);
	const h = fromPoints(heightPt, size.unit);
	const round = (n: number) =>
		Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(2);
	return `Custom ${round(w)}×${round(h)} ${size.unit}`;
}

export function applyOrientation(
	widthPt: number,
	heightPt: number,
	orientation: PageOrientation,
): { widthPt: number; heightPt: number } {
	const portrait = widthPt <= heightPt;
	if (orientation === "portrait") {
		return portrait
			? { widthPt, heightPt }
			: { widthPt: heightPt, heightPt: widthPt };
	}
	return portrait
		? { widthPt: heightPt, heightPt: widthPt }
		: { widthPt, heightPt };
}
