import {
	type RatioOutput,
	type ReframeSettings,
	scaleRatioToQuality,
} from "@/lib/bulk-generate/types";
import { dimensionsForRatio } from "@/lib/mcp/video-format";

const PRESET_PIXELS: Record<string, { w: number; h: number }> = {
	"9:16": { w: 1080, h: 1920 },
	"1:1": { w: 1080, h: 1080 },
	"4:5": { w: 1080, h: 1350 },
	"4:3": { w: 1440, h: 1080 },
	"16:9": { w: 1920, h: 1080 },
	"21:9": { w: 2520, h: 1080 },
};

/** `auto` uses the 1080p short side, same as a new canvas. */
export function effectiveOutputQuality(
	quality: ReframeSettings["outputQuality"] | string | undefined,
): string {
	if (!quality || quality === "auto") return "1080p";
	return quality;
}

/** Pixels for the selected group's assigned templates (the generate run). */
export function resolveGenerateRatios(
	ratioIds: string[],
	quality: ReframeSettings["outputQuality"],
): RatioOutput[] {
	return ratioIds.map((id) => {
		const dims = ratioDimensions(id, quality);
		if (dims && dims.width > 0 && dims.height > 0) return dims;
		return { id, width: 1080, height: 1920 };
	});
}

/** Concrete pixels for one ratio id, including custom `w:h` keys. */
export function ratioDimensions(
	ratioId: string,
	quality: ReframeSettings["outputQuality"],
): RatioOutput | undefined {
	const id = ratioId.trim();
	if (!id) return undefined;
	const scaledQuality = effectiveOutputQuality(quality);
	const preset = PRESET_PIXELS[id];
	if (preset) {
		const { width, height } = scaleRatioToQuality(
			preset.w,
			preset.h,
			scaledQuality,
		);
		return { id, width, height };
	}
	try {
		const size = dimensionsForRatio(id, scaledQuality);
		if (size.width > 0 && size.height > 0) {
			return { id, width: size.width, height: size.height };
		}
	} catch {
		/* parse below */
	}
	const parts = id.split(/[:x/]/);
	if (parts.length === 2) {
		const w = Number(parts[0]);
		const h = Number(parts[1]);
		if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
			const { width, height } = scaleRatioToQuality(w, h, scaledQuality);
			if (width > 0 && height > 0) return { id, width, height };
		}
	}
	return undefined;
}
