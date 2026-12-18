"use client";

import { create } from "zustand";
import {
	loadLocalDocument,
	saveLocalAsset,
	saveLocalDocument,
} from "../local/document-idb";
import { createBlankDocument, touchDocument } from "../model/create-document";
import { newId } from "../model/ids";
import type {
	DocElement,
	DocumentModel,
	DocumentPageSize,
	EditorTool,
	FormElement,
	ShapeElement,
	TextElement,
} from "../model/types";
import { resolvePageSizePt } from "../model/page-sizes";
import { DOCUMENT_INK, DOCUMENT_SHAPE_FILL, DOCUMENT_SHAPE_STROKE } from "../model/default-colors";

type DocumentStore = {
	document: DocumentModel | null;
	activePageId: string | null;
	selectedElementIds: string[];
	statusMessage: string | null;
	busy: boolean;
	dirty: boolean;
	canvasEpoch: number;
	tool: EditorTool;

	setBusy: (busy: boolean, message?: string | null) => void;
	setStatus: (message: string | null) => void;
	setDocument: (doc: DocumentModel, options?: { dirty?: boolean }) => void;
	bumpCanvasEpoch: () => void;
	newBlank: (id?: string) => DocumentModel;
	loadFromIdb: (id: string) => Promise<DocumentModel | null>;
	persist: () => Promise<void>;
	setPageSize: (pageSize: DocumentPageSize) => void;
	setTitle: (title: string) => void;
	setActivePageId: (pageId: string) => void;
	setSelectedElementIds: (ids: string[]) => void;
	setTool: (tool: EditorTool) => void;
	upsertElements: (elements: DocElement[], options?: { resync?: boolean }) => void;
	updateElement: (id: string, patch: Partial<DocElement>) => void;
	removeElements: (ids: string[]) => void;
	toggleElementFlow: (id: string) => void;
	duplicateSelected: () => void;
	addPage: (afterPageId?: string | null) => void;
	deletePage: (pageId: string) => void;
	movePage: (pageId: string, direction: -1 | 1) => void;
	addTextBox: () => void;
	addShape: (shape: ShapeElement["shape"]) => void;
	addFormControl: (control: FormElement["control"]) => void;
	addImageFile: (file: File) => Promise<void>;
};

function withTouch(doc: DocumentModel): DocumentModel {
	return touchDocument(doc);
}

function pageSizeLogical(doc: DocumentModel): { w: number; h: number } {
	const pt = resolvePageSizePt(doc.pageSize);
	return { w: pt.widthPt, h: pt.heightPt };
}

export const useDocumentStore = create<DocumentStore>((set, get) => ({
	document: null,
	activePageId: null,
	selectedElementIds: [],
	statusMessage: null,
	busy: false,
	dirty: false,
	canvasEpoch: 0,
	tool: "select",

	setBusy: (busy, message = null) =>
		set({
			busy,
			statusMessage: message === undefined ? get().statusMessage : message,
		}),

	setStatus: (message) => set({ statusMessage: message }),

	setDocument: (doc, options) =>
		set({
			document: doc,
			activePageId: doc.pages[0]?.id ?? null,
			selectedElementIds: [],
			dirty: options?.dirty ?? false,
			canvasEpoch: get().canvasEpoch + 1,
			tool: "select",
		}),

	bumpCanvasEpoch: () => set({ canvasEpoch: get().canvasEpoch + 1 }),

	newBlank: (id) => {
		const doc = createBlankDocument({ id });
		set({
			document: doc,
			activePageId: doc.pages[0]?.id ?? null,
			selectedElementIds: [],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			statusMessage: "Blank document — edits stay on this device.",
			tool: "select",
		});
		return doc;
	},

	loadFromIdb: async (id) => {
		const rec = await loadLocalDocument(id);
		if (!rec || (rec as { kind?: string }).kind === "workbook") return null;
		const doc = rec as DocumentModel;
		set({
			document: doc,
			activePageId: doc.pages[0]?.id ?? null,
			selectedElementIds: [],
			dirty: false,
			canvasEpoch: get().canvasEpoch + 1,
			statusMessage: "Loaded from on-device storage.",
			tool: "select",
		});
		return doc;
	},

	persist: async () => {
		const doc = get().document;
		if (!doc) return;
		const next = withTouch(doc);
		await saveLocalDocument(next);
		set({ document: next, dirty: false, statusMessage: "Saved on this device." });
	},

	setPageSize: (pageSize) => {
		const doc = get().document;
		if (!doc) return;
		set({
			document: withTouch({ ...doc, pageSize }),
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
		});
	},

	setTitle: (title) => {
		const doc = get().document;
		if (!doc) return;
		set({
			document: withTouch({ ...doc, title }),
			dirty: true,
		});
	},

	setActivePageId: (pageId) =>
		set({ activePageId: pageId, selectedElementIds: [], canvasEpoch: get().canvasEpoch + 1 }),

	setSelectedElementIds: (ids) => set({ selectedElementIds: ids }),

	setTool: (tool) => set({ tool }),

	upsertElements: (elements, options) => {
		const doc = get().document;
		if (!doc || elements.length === 0) return;
		const map = new Map(doc.elements.map((el) => [el.id, el]));
		for (const el of elements) map.set(el.id, el);
		set({
			document: withTouch({ ...doc, elements: [...map.values()] }),
			dirty: true,
			canvasEpoch: options?.resync
				? get().canvasEpoch + 1
				: get().canvasEpoch,
		});
	},

	updateElement: (id, patch) => {
		const doc = get().document;
		if (!doc) return;
		set({
			document: withTouch({
				...doc,
				elements: doc.elements.map((el) =>
					el.id === id ? ({ ...el, ...patch } as DocElement) : el,
				),
			}),
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
		});
	},

	removeElements: (ids) => {
		const doc = get().document;
		if (!doc) return;
		const remove = new Set(ids);
		set({
			document: withTouch({
				...doc,
				elements: doc.elements.filter((el) => !remove.has(el.id)),
			}),
			selectedElementIds: get().selectedElementIds.filter((id) => !remove.has(id)),
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
		});
	},

	toggleElementFlow: (id) => {
		const doc = get().document;
		if (!doc) return;
		set({
			document: withTouch({
				...doc,
				elements: doc.elements.map((el) =>
					el.id === id
						? {
								...el,
								flow: el.flow === "locked" ? "flow" : "locked",
							}
						: el,
				),
			}),
			dirty: true,
		});
	},

	duplicateSelected: () => {
		const doc = get().document;
		const ids = get().selectedElementIds;
		if (!doc || ids.length === 0) return;
		const copies: DocElement[] = [];
		for (const id of ids) {
			const el = doc.elements.find((e) => e.id === id);
			if (!el) continue;
			copies.push({
				...el,
				id: newId("el"),
				x: el.x + 16,
				y: el.y + 16,
			} as DocElement);
		}
		if (copies.length === 0) return;
		set({
			document: withTouch({
				...doc,
				elements: [...doc.elements, ...copies],
			}),
			selectedElementIds: copies.map((c) => c.id),
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
		});
	},

	addPage: (afterPageId) => {
		const doc = get().document;
		if (!doc) return;
		const sorted = [...doc.pages].sort((a, b) => a.order - b.order);
		const afterIdx = afterPageId
			? sorted.findIndex((p) => p.id === afterPageId)
			: sorted.length - 1;
		const insertAt = afterIdx < 0 ? sorted.length : afterIdx + 1;
		const pageId = newId("page");
		const pages = [...sorted];
		pages.splice(insertAt, 0, { id: pageId, order: insertAt });
		const reindexed = pages.map((p, i) => ({ ...p, order: i }));
		set({
			document: withTouch({ ...doc, pages: reindexed }),
			activePageId: pageId,
			selectedElementIds: [],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			statusMessage: "Added page.",
		});
	},

	deletePage: (pageId) => {
		const doc = get().document;
		if (!doc || doc.pages.length <= 1) {
			set({ statusMessage: "Keep at least one page." });
			return;
		}
		const pages = doc.pages
			.filter((p) => p.id !== pageId)
			.sort((a, b) => a.order - b.order)
			.map((p, i) => ({ ...p, order: i }));
		const elements = doc.elements.filter((el) => el.pageId !== pageId);
		const nextActive =
			get().activePageId === pageId
				? pages[0]?.id ?? null
				: get().activePageId;
		set({
			document: withTouch({ ...doc, pages, elements }),
			activePageId: nextActive,
			selectedElementIds: [],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			statusMessage: "Deleted page.",
		});
	},

	movePage: (pageId, direction) => {
		const doc = get().document;
		if (!doc) return;
		const pages = [...doc.pages].sort((a, b) => a.order - b.order);
		const idx = pages.findIndex((p) => p.id === pageId);
		const swap = idx + direction;
		if (idx < 0 || swap < 0 || swap >= pages.length) return;
		const tmp = pages[idx]!;
		pages[idx] = pages[swap]!;
		pages[swap] = tmp;
		const reindexed = pages.map((p, i) => ({ ...p, order: i }));
		set({
			document: withTouch({ ...doc, pages: reindexed }),
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
		});
	},

	addTextBox: () => {
		const doc = get().document;
		const pageId = get().activePageId;
		if (!doc || !pageId) return;
		const { w, h } = pageSizeLogical(doc);
		const el: TextElement = {
			id: newId("el"),
			type: "text",
			pageId,
			x: w * 0.2,
			y: h * 0.2,
			width: w * 0.5,
			height: 28,
			rotation: 0,
			flow: "locked",
			text: "New text",
			fontFamily: "Helvetica, Arial, sans-serif",
			fontSize: 18,
			fontWeight: "normal",
			fontStyle: "normal",
			underline: false,
			fill: DOCUMENT_INK,
			lineHeight: 1.2,
			textAlign: "left",
		};
		set({
			document: withTouch({ ...doc, elements: [...doc.elements, el] }),
			selectedElementIds: [el.id],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			tool: "select",
		});
	},

	addShape: (shape) => {
		const doc = get().document;
		const pageId = get().activePageId;
		if (!doc || !pageId) return;
		const { w, h } = pageSizeLogical(doc);
		const el: ShapeElement = {
			id: newId("el"),
			type: "shape",
			shape,
			pageId,
			x: w * 0.25,
			y: h * 0.25,
			width: shape === "line" ? w * 0.4 : 120,
			height: shape === "line" ? 2 : 80,
			rotation: 0,
			flow: "locked",
			fill: shape === "line" || shape === "path" ? "transparent" : DOCUMENT_SHAPE_FILL,
			stroke: DOCUMENT_SHAPE_STROKE,
			strokeWidth: 2,
			pathD:
				shape === "path"
					? "M 0 40 Q 30 0 60 40 T 120 40"
					: undefined,
		};
		set({
			document: withTouch({ ...doc, elements: [...doc.elements, el] }),
			selectedElementIds: [el.id],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			tool: "select",
		});
	},

	addFormControl: (control) => {
		const doc = get().document;
		const pageId = get().activePageId;
		if (!doc || !pageId) return;
		const { w, h } = pageSizeLogical(doc);
		const el: FormElement = {
			id: newId("el"),
			type: "form",
			control,
			pageId,
			x: w * 0.2,
			y: h * 0.3,
			width: control === "hline" ? w * 0.5 : control === "textfield" ? 180 : 140,
			height: control === "hline" ? 2 : control === "textfield" ? 28 : 22,
			rotation: 0,
			flow: "locked",
			checked: false,
			label: control === "checkbox" ? "Checkbox" : undefined,
			value: control === "textfield" ? "" : undefined,
		};
		set({
			document: withTouch({ ...doc, elements: [...doc.elements, el] }),
			selectedElementIds: [el.id],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			tool: "select",
		});
	},

	addImageFile: async (file) => {
		const doc = get().document;
		const pageId = get().activePageId;
		if (!doc || !pageId) return;
		const bytes = await file.arrayBuffer();
		const assetId = newId("asset");
		await saveLocalAsset(doc.id, assetId, bytes);
		const { w, h } = pageSizeLogical(doc);
		const el: DocElement = {
			id: newId("el"),
			type: "image",
			pageId,
			x: w * 0.2,
			y: h * 0.2,
			width: Math.min(240, w * 0.4),
			height: Math.min(180, h * 0.3),
			rotation: 0,
			flow: "locked",
			assetId,
			opacity: 1,
		};
		set({
			document: withTouch({
				...doc,
				assets: [
					...doc.assets,
					{
						id: assetId,
						mime: file.type || "image/png",
						name: file.name,
						byteLength: bytes.byteLength,
					},
				],
				elements: [...doc.elements, el],
			}),
			selectedElementIds: [el.id],
			dirty: true,
			canvasEpoch: get().canvasEpoch + 1,
			tool: "select",
			statusMessage: `Inserted image “${file.name}” locally.`,
		});
	},
}));
