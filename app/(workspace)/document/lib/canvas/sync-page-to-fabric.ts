import {
	type Canvas,
	Ellipse,
	FabricImage,
	type FabricObject,
	FabricText,
	IText,
	Line,
	Path,
	Rect,
} from "fabric";
import type {
	DocElement,
	DocumentPage,
	FormElement,
	ShapeElement,
	TextElement,
} from "../model/types";
import {
	isUnmodifiedPdfShape,
	PDF_SHAPE_HIT_FILL,
} from "../pdf/pdf-shapes";
import {
	isTransparentFill,
	isUnmodifiedPdfText,
	PDF_TEXT_EDIT_BACKGROUND,
	PDF_TEXT_EDIT_FILL,
} from "../pdf/pdf-text";

const PAGE_BG = "#ffffff";
const PAGE_BORDER = "#cbd5e1";
/** Fabric 7 defaults origin to center; page coords are top-left. */
const TOP_LEFT = { originX: "left" as const, originY: "top" as const };

export type FabricSyncContext = {
	documentId: string;
	page: DocumentPage;
	elements: DocElement[];
	width: number;
	height: number;
	loadAssetUrl: (assetId: string) => Promise<string | null>;
};

function elementIdOf(obj: FabricObject): string | undefined {
	const data = obj.get("data") as { elementId?: string } | undefined;
	return data?.elementId;
}

export function readTextElementFromObject(
	obj: FabricObject,
	pageId: string,
): TextElement | null {
	if (!(obj instanceof IText)) return null;
	const id = elementIdOf(obj);
	if (!id) return null;
	const data = obj.get("data") as
		| { source?: TextElement["source"] }
		| undefined;
	const fill = typeof obj.fill === "string" && obj.fill ? obj.fill : "#111827";
	return {
		id,
		type: "text",
		pageId,
		x: obj.left ?? 0,
		y: obj.top ?? 0,
		width: (obj.width ?? 0) * (obj.scaleX ?? 1),
		height: (obj.height ?? 0) * (obj.scaleY ?? 1),
		rotation: obj.angle ?? 0,
		flow: "locked",
		text: obj.text ?? "",
		fontFamily: obj.fontFamily ?? "Helvetica, Arial, sans-serif",
		fontSize: obj.fontSize ?? 14,
		fontWeight:
			obj.fontWeight === "bold" || obj.fontWeight === 700 ? "bold" : "normal",
		fontStyle: obj.fontStyle === "italic" ? "italic" : "normal",
		underline: Boolean(obj.underline),
		fill,
		lineHeight: obj.lineHeight ?? 1.15,
		textAlign:
			obj.textAlign === "center" || obj.textAlign === "right"
				? obj.textAlign
				: "left",
		source: data?.source,
	};
}

function pdfHitLayerLocks(locked: boolean) {
	return {
		lockMovementX: locked,
		lockMovementY: locked,
		lockScalingX: locked,
		lockScalingY: locked,
		lockRotation: locked,
		hasControls: !locked,
	};
}

/** Make imported PDF hit-layer text visible when the user starts editing it. */
export function revealImportedPdfText(obj: FabricObject): boolean {
	const data = obj.get("data") as { source?: string } | undefined;
	if (data?.source !== "pdf-text") return false;
	const fill = typeof obj.fill === "string" ? obj.fill : "";
	if (!isTransparentFill(fill)) return false;
	obj.set({
		fill: PDF_TEXT_EDIT_FILL,
		textBackgroundColor: PDF_TEXT_EDIT_BACKGROUND,
		...pdfHitLayerLocks(false),
	});
	return true;
}

/** Paint extracted PDF button chrome only after the user actually changes it. */
export function revealImportedPdfShape(obj: FabricObject): boolean {
	const data = obj.get("data") as
		| {
				source?: string;
				pdfFill?: string;
				pdfStroke?: string;
		  }
		| undefined;
	if (data?.source !== "pdf-shape") return false;
	const fill = typeof obj.fill === "string" ? obj.fill : "";
	if (!isTransparentFill(fill)) return false;
	const pdfFill = data.pdfFill && data.pdfFill !== "transparent" ? data.pdfFill : "";
	obj.set({
		fill: pdfFill,
		stroke: data.pdfStroke || "#1d4ed8",
		...pdfHitLayerLocks(false),
	});
	data.source = undefined;
	return true;
}

function boxesOverlap(
	a: { left: number; top: number; width: number; height: number },
	b: { left: number; top: number; width: number; height: number },
): number {
	const ix = Math.max(
		0,
		Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left),
	);
	const iy = Math.max(
		0,
		Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top),
	);
	return ix * iy;
}

function fabricBox(obj: FabricObject) {
	return {
		left: obj.left ?? 0,
		top: obj.top ?? 0,
		width: (obj.width ?? 0) * (obj.scaleX ?? 1),
		height: (obj.height ?? 0) * (obj.scaleY ?? 1),
	};
}

/** Double-click a PDF button shape → edit the extracted label underneath. */
export function enterEditingPdfTextUnderShape(
	canvas: Canvas,
	target: FabricObject,
): boolean {
	const data = target.get("data") as { source?: string } | undefined;
	if (data?.source !== "pdf-shape") return false;
	const shapeBox = fabricBox(target);
	let best: IText | null = null;
	let bestArea = 0;
	for (const obj of canvas.getObjects()) {
		if (!(obj instanceof IText)) continue;
		const od = obj.get("data") as { source?: string } | undefined;
		if (od?.source !== "pdf-text") continue;
		const area = boxesOverlap(shapeBox, fabricBox(obj));
		if (area > bestArea) {
			bestArea = area;
			best = obj;
		}
	}
	if (!best || bestArea < 4) return false;
	canvas.setActiveObject(best);
	revealImportedPdfText(best);
	best.enterEditing();
	best.selectAll();
	return true;
}

function addShape(canvas: Canvas, el: ShapeElement) {
	const hitLayer = isUnmodifiedPdfShape(el);
	const common = {
		...TOP_LEFT,
		left: el.x,
		top: el.y,
		angle: el.rotation,
		fill: hitLayer
			? PDF_SHAPE_HIT_FILL
			: el.fill === "transparent"
				? ""
				: el.fill,
		stroke: hitLayer ? PDF_SHAPE_HIT_FILL : el.stroke,
		strokeWidth: el.strokeWidth,
		perPixelTargetFind: false,
		hoverCursor: hitLayer ? "pointer" : "move",
		...pdfHitLayerLocks(hitLayer),
		data: {
			elementId: el.id,
			role: "element",
			kind: "shape",
			shape: el.shape,
			source: el.source,
			pdfFill: el.fill,
			pdfStroke: el.stroke,
		},
	};
	if (el.shape === "rect") {
		canvas.add(
			new Rect({
				...common,
				width: el.width,
				height: el.height,
			}),
		);
	} else if (el.shape === "ellipse") {
		canvas.add(
			new Ellipse({
				...common,
				rx: el.width / 2,
				ry: el.height / 2,
			}),
		);
	} else if (el.shape === "line") {
		canvas.add(
			new Line([0, 0, el.width, 0], {
				...common,
				fill: "",
			}),
		);
	} else if (el.shape === "path" && el.pathD) {
		canvas.add(
			new Path(el.pathD, {
				...common,
				scaleX: 1,
				scaleY: 1,
			}),
		);
	}
}

function addForm(canvas: Canvas, el: FormElement) {
	if (el.control === "hline") {
		canvas.add(
			new Line([0, 0, el.width, 0], {
				...TOP_LEFT,
				left: el.x,
				top: el.y,
				stroke: "#334155",
				strokeWidth: 2,
				data: {
					elementId: el.id,
					role: "element",
					kind: "form",
					control: el.control,
				},
			}),
		);
		return;
	}
	if (el.control === "checkbox") {
		const box = new Rect({
			...TOP_LEFT,
			left: el.x,
			top: el.y,
			width: 18,
			height: 18,
			fill: "#fff",
			stroke: "#334155",
			strokeWidth: 1.5,
			data: {
				elementId: el.id,
				role: "element",
				kind: "form",
				control: "checkbox",
				checked: el.checked,
			},
		});
		canvas.add(box);
		if (el.checked) {
			canvas.add(
				new FabricText("✓", {
					...TOP_LEFT,
					left: el.x + 2,
					top: el.y - 1,
					fontSize: 16,
					fill: "#16a34a",
					selectable: false,
					evented: false,
					data: { role: "form-decoration", parentId: el.id },
				}),
			);
		}
		if (el.label) {
			canvas.add(
				new FabricText(el.label, {
					...TOP_LEFT,
					left: el.x + 26,
					top: el.y,
					fontSize: 14,
					fill: "#111827",
					selectable: false,
					evented: false,
					data: { role: "form-decoration", parentId: el.id },
				}),
			);
		}
		return;
	}
	// textfield
	canvas.add(
		new Rect({
			...TOP_LEFT,
			left: el.x,
			top: el.y,
			width: el.width,
			height: el.height,
			fill: "#fff",
			stroke: "#64748b",
			strokeWidth: 1,
			data: {
				elementId: el.id,
				role: "element",
				kind: "form",
				control: "textfield",
				value: el.value ?? "",
			},
		}),
	);
	if (el.value) {
		canvas.add(
			new FabricText(el.value, {
				...TOP_LEFT,
				left: el.x + 6,
				top: el.y + 4,
				fontSize: 13,
				fill: "#111827",
				selectable: false,
				evented: false,
				data: { role: "form-decoration", parentId: el.id },
			}),
		);
	}
}

export async function syncPageToFabric(
	canvas: Canvas,
	ctx: FabricSyncContext,
): Promise<void> {
	canvas.clear();
	canvas.backgroundColor = "#e2e8f0";
	canvas.clipPath = undefined;

	canvas.add(
		new Rect({
			...TOP_LEFT,
			left: 0,
			top: 0,
			width: ctx.width,
			height: ctx.height,
			fill: PAGE_BG,
			stroke: PAGE_BORDER,
			strokeWidth: 1,
			selectable: false,
			evented: false,
			data: { role: "page-frame" },
		}),
	);

	if (ctx.page.underlay) {
		const url = await ctx.loadAssetUrl(ctx.page.underlay.assetId);
		if (url) {
			const img = await FabricImage.fromURL(url, { crossOrigin: "anonymous" });
			img.set({
				...TOP_LEFT,
				left: 0,
				top: 0,
				selectable: false,
				evented: false,
				opacity: 1,
				imageSmoothing: true,
				data: { role: "underlay", assetId: ctx.page.underlay.assetId },
			});
			img.scaleX = ctx.width / Math.max(1, img.width ?? 1);
			img.scaleY = ctx.height / Math.max(1, img.height ?? 1);
			canvas.add(img);
		}
	}

	for (const el of ctx.elements) {
		if (el.type === "text") {
			const hitLayer = isUnmodifiedPdfText(el);
			canvas.add(
				new IText(el.text, {
					left: el.x,
					top: el.y,
					fontSize: el.fontSize,
					fontFamily: el.fontFamily,
					fontWeight: el.fontWeight ?? "normal",
					fontStyle: el.fontStyle ?? "normal",
					underline: el.underline ?? false,
					fill: el.fill,
					textBackgroundColor:
						el.source === "pdf-text" && !hitLayer
							? PDF_TEXT_EDIT_BACKGROUND
							: undefined,
					lineHeight: el.lineHeight,
					textAlign: el.textAlign,
					angle: el.rotation,
					originX: "left",
					originY: "top",
					...pdfHitLayerLocks(hitLayer),
					data: {
						elementId: el.id,
						role: "element",
						kind: "text",
						source: el.source,
					},
				}),
			);
		} else if (el.type === "image") {
			const url = await ctx.loadAssetUrl(el.assetId);
			if (!url) continue;
			const img = await FabricImage.fromURL(url, { crossOrigin: "anonymous" });
			img.set({
				...TOP_LEFT,
				left: el.x,
				top: el.y,
				angle: el.rotation,
				opacity: el.opacity,
				data: {
					elementId: el.id,
					role: "element",
					kind: "image",
					assetId: el.assetId,
				},
			});
			const iw = Math.max(1, img.width ?? el.width);
			const ih = Math.max(1, img.height ?? el.height);
			img.scaleX = el.width / iw;
			img.scaleY = el.height / ih;
			canvas.add(img);
		} else if (el.type === "shape") {
			addShape(canvas, el);
		} else if (el.type === "form") {
			addForm(canvas, el);
		}
	}

	canvas.requestRenderAll();
}

export function collectElementUpdatesFromCanvas(
	canvas: Canvas,
	pageId: string,
	existing: DocElement[],
): DocElement[] {
	const byId = new Map(existing.map((el) => [el.id, el]));
	const updates: DocElement[] = [];
	const seen = new Set<string>();

	for (const obj of canvas.getObjects()) {
		const data = obj.get("data") as
			| {
					role?: string;
					elementId?: string;
					kind?: string;
					shape?: ShapeElement["shape"];
					control?: FormElement["control"];
					assetId?: string;
					checked?: boolean;
					value?: string;
					source?: string;
			  }
			| undefined;
		if (data?.role !== "element" || !data.elementId) continue;
		if (seen.has(data.elementId)) continue;
		seen.add(data.elementId);
		const prev = byId.get(data.elementId);

		const textEl = readTextElementFromObject(obj, pageId);
		if (textEl) {
			const prevText = prev?.type === "text" ? prev : null;
			updates.push({
				...textEl,
				flow: prev?.flow ?? "locked",
				groupId: prev?.groupId,
				source: textEl.source ?? prevText?.source,
			});
			continue;
		}

		const base = {
			id: data.elementId,
			pageId,
			x: obj.left ?? 0,
			y: obj.top ?? 0,
			width: (obj.width ?? 0) * (obj.scaleX ?? 1),
			height: (obj.height ?? 0) * (obj.scaleY ?? 1),
			rotation: obj.angle ?? 0,
			flow: prev?.flow ?? ("locked" as const),
			groupId: prev?.groupId,
		};

		if (prev?.type === "shape" || data.kind === "shape") {
			const shapePrev = prev?.type === "shape" ? prev : null;
			const fabricFill =
				typeof obj.fill === "string" && obj.fill ? obj.fill : "";
			const stillHit =
				shapePrev?.source === "pdf-shape" &&
				data.source === "pdf-shape" &&
				isTransparentFill(fabricFill);
			updates.push({
				...base,
				type: "shape",
				shape: shapePrev?.shape ?? data.shape ?? "rect",
				fill: stillHit
					? (shapePrev?.fill ?? "transparent")
					: fabricFill || (shapePrev?.fill ?? "transparent"),
				stroke: stillHit
					? (shapePrev?.stroke ?? "#1d4ed8")
					: typeof obj.stroke === "string"
						? obj.stroke
						: (shapePrev?.stroke ?? "#1d4ed8"),
				strokeWidth: obj.strokeWidth ?? shapePrev?.strokeWidth ?? 2,
				pathD: shapePrev?.pathD,
				source: stillHit ? "pdf-shape" : undefined,
			});
			continue;
		}

		if (prev?.type === "form" || data.kind === "form") {
			const formPrev = prev?.type === "form" ? prev : null;
			updates.push({
				...base,
				type: "form",
				control: formPrev?.control ?? data.control ?? "checkbox",
				checked: formPrev?.checked ?? data.checked,
				label: formPrev?.label,
				value: formPrev?.value ?? data.value,
			});
			continue;
		}

		updates.push({
			...base,
			type: "image",
			assetId:
				data.assetId ||
				(prev && prev.type === "image" ? prev.assetId : "") ||
				"",
			opacity: obj.opacity ?? 1,
		});
	}

	// Preserve elements not represented as primary fabric objects (e.g. math)
	for (const el of existing) {
		if (!seen.has(el.id) && el.type === "math") updates.push(el);
	}
	return updates;
}
