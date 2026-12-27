/**
 * graphics-sideband.ts — give a newly created shape somewhere to be saved.
 *
 * Shape clips live in the GraphicsEngine, not in `timeline.tracks`, so the
 * template writer can't find them by walking the timeline. It reads them from the
 * ShotStack side-band, `project._shotstack.shapeClipData`, which is populated when
 * a template is IMPORTED. Both places that sync live geometry back into that map
 * skip a clip with no entry:
 *
 *   openReelToShotstack:   `if (!origAsset) continue;`
 *   editor-host:  `if (!data) continue;`
 *
 * A shape the user drew in the editor never had an import, so it had no entry, so
 * it was silently dropped from every save and every render — visible in the
 * preview, absent from the MP4. This writes the entry at creation time, which is
 * the one point both the Assets panel and the MCP tool go through.
 *
 * The numbers here have to invert what the importer does, or a saved shape comes
 * back a different size. `GraphicsEngine.renderShape` draws into a square of
 * `min(canvasW, canvasH) * 0.15` scaled by the transform, and the importer encodes
 * that as `scale = data.scale * (width / baseSize)`. Writing `scale: 1` and
 * `width: scale.x * baseSize` makes the round trip the identity.
 */

import type { Project, ShapeClip, StickerClip, SVGClip } from "@actioneditor/core";
import { withoutSvgEntry } from "@/lib/editor/sideband/svg-clip";

/** The square a shape is drawn into before its transform scale is applied. */
export const SHAPE_BASE_SIZE_FRACTION = 0.15;

export function shapeBaseSize(canvasWidth: number, canvasHeight: number): number {
	return Math.min(canvasWidth, canvasHeight) * SHAPE_BASE_SIZE_FRACTION;
}

/**
 * A shape's fill as the saved file can say it: one colour and how solid it is.
 * No fill is a colour with no opacity (the format has no word for it), so a
 * hollow frame stays hollow: it was saved as solid blue, over its title.
 */
function savedFill(fill: ShapeClip["style"]["fill"] | undefined): { color: string; opacity: number } {
	if (fill?.type === "none") return { color: fill.color ?? "#ffffff", opacity: 0 };
	const color = fill?.type === "gradient" ? fill.gradient?.stops[0]?.color : undefined;
	return { color: color ?? fill?.color ?? "#3b82f6", opacity: fill?.opacity ?? 1 };
}

/**
 * The `_shotstack.shapeClipData` entry describing `clip`.
 *
 * `originalAsset` is not decoration: `openReelToShotstack` returns early without
 * it, and the ShotStack→OpenReel importer reads the shape's type and styling from
 * it rather than from the sibling fields.
 */
export function shapeSidebandEntry(
	clip: ShapeClip,
	canvas: { width: number; height: number },
): Record<string, unknown> {
	const base = shapeBaseSize(canvas.width, canvas.height);
	const scaleX = clip.transform?.scale?.x ?? 1;
	const scaleY = clip.transform?.scale?.y ?? 1;
	const width = Math.max(1, Math.round(scaleX * base));
	const height = Math.max(1, Math.round(scaleY * base));

	const fill = savedFill(clip.style?.fill);
	const strokeColor = clip.style?.stroke?.color;
	const strokeWidth = clip.style?.stroke?.width ?? 0;
	const cornerRadius = clip.style?.cornerRadius ?? 0;

	return {
		shapeType: clip.shapeType,
		fillColor: fill.color,
		fillOpacity: fill.opacity,
		strokeColor,
		strokeWidth,
		cornerRadius,
		width,
		height,
		startTime: clip.startTime,
		duration: clip.duration,
		trackId: clip.trackId,
		// The side-band stores position as an offset from centre, where the clip
		// stores a 0..1 point.
		position: {
			x: (clip.transform?.position?.x ?? 0.5) - 0.5,
			y: (clip.transform?.position?.y ?? 0.5) - 0.5,
		},
		positionAnchor: "center",
		canvasWidth: canvas.width,
		canvasHeight: canvas.height,
		// 1, so the importer's `scale * (width / baseSize)` reproduces the transform
		// scale exactly.
		scale: 1,
		opacity: clip.transform?.opacity ?? 1,
		rotation: clip.transform?.rotation ?? 0,
		originalAsset: {
			type: "shape",
			shape: clip.shapeType,
			fill,
			...(strokeColor && strokeWidth > 0
				? { stroke: { color: strokeColor, width: strokeWidth } }
				: {}),
			rectangle: { width, height, cornerRadius },
			width,
			height,
		},
		originalClip: { width, height },
	};
}

/**
 * `project` with `clip` recorded in the shape side-band.
 *
 * A clip that already has an entry is only updated where its styling is
 * concerned. Its position, anchor and size are left to the save-time sync in
 * `editor-host`, which knows how to invert an imported shape's anchor
 * offset — an imported shape can be anchored to a corner rather than the centre,
 * and overwriting that here would move it.
 *
 * Restyling was the other half of the same hole: neither sync path writes fill,
 * stroke or corner radius back, so recolouring a shape showed in the preview and
 * exported in its original colour.
 */
export function withShapeSideband<P extends Project>(
	project: P,
	clip: ShapeClip,
): P {
	const p = project as unknown as Record<string, unknown>;
	const shot = { ...((p._shotstack as Record<string, unknown>) ?? {}) };
	const map = { ...((shot.shapeClipData as Record<string, unknown>) ?? {}) };
	const canvas = {
		width: project.settings.width || 1080,
		height: project.settings.height || 1080,
	};

	const existing = map[clip.id] as Record<string, unknown> | undefined;
	if (!existing) {
		map[clip.id] = shapeSidebandEntry(clip, canvas);
	} else {
		const fresh = shapeSidebandEntry(clip, canvas);
		const freshAsset = fresh.originalAsset as Record<string, unknown>;
		// Without its outline: one that was taken off stayed in the saved shape.
		const { stroke: _was, ...existingAsset } = (existing.originalAsset ?? {}) as Record<string, unknown>;
		const existingRect = (existingAsset.rectangle ?? {}) as Record<string, unknown>;
		map[clip.id] = {
			...existing,
			shapeType: fresh.shapeType,
			fillColor: fresh.fillColor,
			fillOpacity: fresh.fillOpacity,
			strokeColor: fresh.strokeColor,
			strokeWidth: fresh.strokeWidth,
			cornerRadius: fresh.cornerRadius,
			opacity: fresh.opacity,
			rotation: fresh.rotation,
			originalAsset: {
				...existingAsset,
				type: "shape",
				shape: fresh.shapeType,
				fill: freshAsset.fill,
				...(freshAsset.stroke ? { stroke: freshAsset.stroke } : {}),
				rectangle: { ...existingRect, cornerRadius: fresh.cornerRadius },
			},
		};
	}

	shot.shapeClipData = map;
	return { ...p, _shotstack: shot } as unknown as P;
}

/**
 * `project` with `clipId` dropped from the shape side-band.
 *
 * The counterpart to {@link withShapeSideband}, for a clip that has stopped
 * being a shape. The entry is what makes a shape survive a save, so leaving it
 * behind after converting to an SVG or a sticker means the next load rebuilds
 * the shape as well and the graphic comes back twice.
 */
function withoutShapeSideband<P extends Project>(
	project: P,
	clipId: string,
): P {
	const p = project as unknown as Record<string, unknown>;
	const shot = p._shotstack as Record<string, unknown> | undefined;
	const map = shot?.shapeClipData as Record<string, unknown> | undefined;
	if (!map || !(clipId in map)) return project;

	const { [clipId]: _removed, ...rest } = map;
	return {
		...p,
		_shotstack: { ...shot, shapeClipData: rest },
	} as unknown as P;
}

/**
 * `project` with a drawing's markup as its clip has it. The save writes the markup
 * from the clip's record and never reads it back from the clip, which may hold what
 * a link in the record was fetched as. A clip with no record gets one at the save.
 */
export function withSvgMarkup<P extends Project>(project: P, clip: SVGClip): P {
	const p = project as unknown as Record<string, unknown>;
	const shot = p._shotstack as Record<string, unknown> | undefined;
	const map = shot?.svgClipData as Record<string, Record<string, unknown>> | undefined;
	const record = map?.[clip.id];
	if (!record) return project;
	const src = clip.svgContent;
	const originalAsset = { ...(record.originalAsset as Record<string, unknown>), type: "svg", src };
	return {
		...p,
		_shotstack: {
			...shot,
			svgClipData: { ...map, [clip.id]: { ...record, svgSrc: src, originalAsset } },
		},
	} as unknown as P;
}

/**
 * `project` with a graphic's record saying what the graphic is after a conversion, an
 * undo or a redo: a record of the kind it was brought that one back on the next open.
 * `was`: the graphic before, whose drawing keeps its record's link when it is the same.
 */
export function withGraphicRecord<P extends Project>(
	project: P,
	clip: { id: string; type: string },
	was?: unknown,
): P {
	const next = clip.type === "shape" ? withShapeSideband(project, clip as ShapeClip) : withoutShapeSideband(project, clip.id);
	if (clip.type === "svg") {
		const svg = clip as SVGClip;
		return svg.svgContent === (was as SVGClip | undefined)?.svgContent ? next : withSvgMarkup(next, svg);
	}
	const shot = (next as unknown as { _shotstack?: { svgClipData?: Record<string, unknown> } })._shotstack;
	if (!shot?.svgClipData) return next;
	return { ...next, _shotstack: { ...shot, svgClipData: withoutSvgEntry(shot.svgClipData, clip.id) } };
}

/**
 * A sticker or emoji as SVG markup wrapping its rendered image.
 *
 * Stickers have no persistence of their own — neither converter direction mentions
 * them, so a sticker clip is runtime-only and disappears on save. Rather than
 * teach the converter a fourth graphics kind, callers that need a sticker to
 * survive can add it as an SVG clip, which already round-trips: the emoji is
 * already rasterised to a PNG data URL by `StickerLibrary.emojiToDataUrl`, so
 * wrapping that in an `<svg>` renders identically to the sticker renderer.
 */
export function stickerAsSvg(clip: Pick<StickerClip, "imageUrl">, size = 128): string {
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
		`<image href="${clip.imageUrl}" x="0" y="0" width="${size}" height="${size}"/>` +
		`</svg>`
	);
}
