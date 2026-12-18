import { isPortraitRatio, parseRatioPair } from "./catalog";
import { parseBulletLines } from "./parse-slots";
import type { ComposeScene, PickInput, PickResult } from "./types";

function ratioMismatch(canvas?: string, source?: string): boolean {
	if (!canvas || !source) return false;
	const c = parseRatioPair(canvas);
	const s = parseRatioPair(source);
	return Math.abs(c.w / c.h - s.w / s.h) > 0.08;
}

export function pickScenes(input: PickInput): PickResult {
	const scenes: ComposeScene[] = [];
	const wantTitle = input.wantTitle !== false;
	const wantOutro = input.wantOutro !== false;
	const canvas = input.canvasRatio ?? "9:16";
	const bullets =
		input.bulletCount ?? parseBulletLines(input.textBlocks?.[0] ?? "").length;
	const images = input.imageCount ?? (input.hasImages ? 3 : 0);
	const longForm =
		input.longForm ||
		input.hasPdf ||
		(input.textBlocks ?? []).join("").length > 600;

	if (wantTitle) {
		scenes.push({
			kind: "title",
			values: { TITLE: input.textBlocks?.[0]?.slice(0, 80) ?? "Title" },
		});
	}

	const sourceCount = input.sourceCount ?? (longForm ? 1 : 0);
	if (longForm || sourceCount > 1) {
		const n = Math.max(1, sourceCount);
		for (let i = 0; i < n; i++) {
			scenes.push({
				kind: "slideshow",
				values: {
					SOURCE: input.textBlocks?.[i] ?? input.textBlocks?.[0] ?? "",
				},
				expand: {
					slideCount: 5,
					includeTitleSlide: false,
					includeOutroSlide: false,
					narrationEnabled: input.narrationEnabled,
				},
			});
		}
	} else if (input.hasFootage && ratioMismatch(canvas, input.footageRatio)) {
		scenes.push({
			kind: "fitted_media_title_captions",
			values: {
				TITLE: input.textBlocks?.[0]?.slice(0, 80) ?? "Title",
				CLIP_SRC: "",
			},
			sourceRatio: input.footageRatio,
		});
	} else if (input.hasFootage) {
		scenes.push({
			kind: "footage",
			values: { CLIP_SRC: "" },
		});
	} else if (images >= 5 && bullets < 3) {
		scenes.push({
			kind: "media_sequence",
			values: { MEDIA: [] },
			motion: { MEDIA: { recipe: "crossfade", secondsPerItem: 3 } },
		});
	} else if (bullets >= 3) {
		scenes.push({
			kind: "title_bullets",
			values: { TITLE: "Key points", BODY: input.textBlocks?.[0] ?? "" },
			motion: {
				BODY: {
					recipe: input.narrationEnabled ? "with_speech" : "sequence_lines",
					secondsPerItem: 2,
					stack: "accumulate",
					enter: "slide-left",
				},
			},
		});
	} else if (input.hasImages) {
		scenes.push({
			kind: "split_media_start",
			values: {
				TITLE: input.textBlocks?.[0]?.slice(0, 80) ?? "Title",
				BODY: input.textBlocks?.[1] ?? "",
				MEDIA: "",
			},
		});
	} else {
		scenes.push({
			kind: "title_body",
			values: {
				TITLE: input.textBlocks?.[0]?.slice(0, 80) ?? "Title",
				BODY: input.textBlocks?.[1] ?? input.textBlocks?.[0] ?? "",
			},
		});
	}

	if (wantOutro) {
		scenes.push({
			kind: "cta",
			values: { TITLE: "Thanks", CTA: "Follow for more" },
		});
	}

	void isPortraitRatio;
	return { scenes };
}
