import { mergeToken } from "@/lib/bulk-generate/merge-keys";
import { cornerZone } from "@/lib/editor/corner-zone";
import { canvasForRatio } from "./ratios";
import { placeLines } from "./layout";
import type { ImageTemplatePlan, ResolvedLook, TemplatePicture } from "./types";

type MergeEntry = { find: string; replace: string };

type ShotstackEdit = {
	timeline: {
		background: string;
		tracks: Array<{ clips: Array<Record<string, unknown>> }>;
	};
	output: {
		format: "png";
		size: { width: number; height: number };
		fps: number;
	};
	merge: MergeEntry[];
};

function clip(
	asset: Record<string, unknown>,
	position: string,
	offset?: { x: number; y: number },
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		asset,
		start: 0,
		length: 5,
		position,
		...(offset && (offset.x !== 0 || offset.y !== 0) ? { offset } : {}),
		...extra,
	};
}

function titleAsset(
	key: string,
	look: ResolvedLook,
	size: number,
	accent: boolean,
	align: "left" | "center",
): Record<string, unknown> {
	return {
		type: "title",
		text: mergeToken(key),
		font: {
			family: mergeToken(accent ? "HEADING_FONT" : "BODY_FONT"),
			size,
			color: accent ? mergeToken("ACCENT") : look.textOnField,
		},
		align: { horizontal: align },
	};
}

function fieldRect(width: number, height: number): Record<string, unknown> {
	return clip(
		{
			type: "shape",
			shape: "rectangle",
			fill: { color: mergeToken("FIELD") },
			rectangle: { width, height },
		},
		"center",
	);
}

function imageClip(key: string, fit: "cover" | "contain", position: string): Record<string, unknown> {
	return clip({ type: "image", src: mergeToken(key) }, position, undefined, { fit });
}

function upsert(merge: MergeEntry[], key: string, replace: string) {
	const found = merge.find((entry) => entry.find === key);
	if (found) found.replace = replace;
	else merge.push({ find: key, replace });
}

/**
 * One still for one ratio. Photo frames use the picture. Text frames are a
 * field plus titles. A mixed frame keeps the picture and lays the words on top.
 * Designed type is never a reframed bitmap.
 */
export function buildImageTemplateEdit(opts: {
	plan: ImageTemplatePlan;
	look: ResolvedLook;
	ratioId: string;
	images: Record<string, string>;
}): ShotstackEdit {
	const size = canvasForRatio(opts.ratioId);
	const merge: MergeEntry[] = [];
	upsert(merge, "FIELD", opts.look.field);
	upsert(merge, "ACCENT", opts.look.accent);
	upsert(merge, "HEADING_FONT", opts.look.headingFont);
	upsert(merge, "BODY_FONT", opts.look.bodyFont);
	if (opts.look.logoUrl) upsert(merge, "LOGO", opts.look.logoUrl);

	const front: Array<Record<string, unknown>> = [];
	const back: Array<Record<string, unknown>> = [];

	if (opts.plan.class === "photo") {
		const key = "PHOTO";
		upsert(merge, key, opts.images[key] ?? opts.images.PHOTO ?? "");
		back.push(imageClip(key, "cover", "center"));
		back.push(fieldRect(size.width, size.height));
	} else {
		for (const line of placeLines(opts.ratioId, opts.plan.lines)) {
			if (line.role === "brand" && opts.look.logoUrl) continue;
			upsert(merge, line.key, line.text);
			const accent = line.accent && line.role !== "cta";
			const label = clip(
				titleAsset(line.key, opts.look, line.size, accent, line.align),
				"center",
				{ x: line.x, y: line.y },
			);
			if (line.role === "cta") {
				const asset = label.asset as { font: { color: string } };
				asset.font.color = opts.look.textOnAccent;
			}
			front.push(label);
			if (line.role === "cta") {
				front.push(
					clip(
						{
							type: "shape",
							shape: "rectangle",
							fill: { color: mergeToken("ACCENT") },
							rectangle: { width: 280, height: 72, cornerRadius: 12 },
						},
						"center",
						{ x: line.x, y: line.y },
					),
				);
			}
		}
		if (opts.look.logoUrl) {
			front.push(
				// By zone: a `bottomLeft` anchor loaded at the bottom centre, since the
				// reader matches lowercase only, and the box fits any logo aspect.
				clip(
					{ type: "image", src: mergeToken("LOGO") },
					"center",
					undefined,
					{ fit: "contain", scale: 1, openreelZone: cornerZone("bottomLeft", size, 0.18, 0.06) },
				),
			);
		}
		for (const picture of opts.plan.pictures) {
			pushPicture(picture, opts.images, merge, back, front);
		}
		back.push(fieldRect(size.width, size.height));
	}

	return {
		timeline: {
			background: mergeToken("FIELD"),
			tracks: [...front.map((item) => ({ clips: [item] })), ...back.map((item) => ({ clips: [item] }))],
		},
		output: {
			format: "png",
			size,
			fps: 30,
		},
		merge,
	};
}

function pushPicture(
	picture: TemplatePicture,
	images: Record<string, string>,
	merge: MergeEntry[],
	back: Array<Record<string, unknown>>,
	front: Array<Record<string, unknown>>,
) {
	upsert(merge, picture.key, images[picture.key] ?? "");
	if (picture.role === "background") {
		back.push(imageClip(picture.key, "cover", "center"));
		return;
	}
	front.push(
		imageClip(
			picture.key,
			"contain",
			picture.role === "person" ? "top" : "center",
		),
	);
}

export function mergeRowValues(edit: ShotstackEdit): Record<string, string> {
	const values: Record<string, string> = {};
	for (const entry of edit.merge) {
		if (entry.replace) values[entry.find] = entry.replace;
	}
	return values;
}
