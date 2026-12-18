/** Versioned document model for the browser-local page editor. */

import type { DocumentRemoteSource } from "../remote-source";
import type { LocalRecordKind } from "../sheet/types";

export type PageSizePresetName =
	| "letter"
	| "a4"
	| "legal"
	| "tabloid"
	| "a3"
	| "a5";

export type PageOrientation = "portrait" | "landscape";

export type DocumentPageSize =
	| {
			kind: "preset";
			name: PageSizePresetName;
			orientation: PageOrientation;
	  }
	| {
			kind: "custom";
			widthPt: number;
			heightPt: number;
			/** Display unit for the custom size form (stored with the size). */
			unit: CustomSizeUnit;
	  };

export type CustomSizeUnit = "pt" | "mm" | "in";

export type FlowMode = "locked" | "flow";

export type FontWeight = "normal" | "bold";

export type DocElementBase = {
	id: string;
	pageId: string;
	x: number;
	y: number;
	width: number;
	height: number;
	rotation: number;
	flow: FlowMode;
	groupId?: string;
	locked?: boolean;
};

export type TextElement = DocElementBase & {
	type: "text";
	text: string;
	fontFamily: string;
	fontSize: number;
	fontWeight: FontWeight;
	fontStyle: "normal" | "italic";
	underline: boolean;
	fill: string;
	lineHeight: number;
	textAlign: "left" | "center" | "right";
	/** Hit-layer text extracted from a PDF underlay (not user-authored). */
	source?: "pdf-text";
};

export type ImageElement = DocElementBase & {
	type: "image";
	assetId: string;
	opacity: number;
};

export type MathElement = DocElementBase & {
	type: "math";
	latex: string;
};

export type ShapeKind = "rect" | "ellipse" | "line" | "path";

export type ShapeElement = DocElementBase & {
	type: "shape";
	shape: ShapeKind;
	fill: string;
	stroke: string;
	strokeWidth: number;
	/** SVG path `d` when shape === "path". */
	pathD?: string;
	/** Hit-layer control extracted from a PDF underlay (not user-authored). */
	source?: "pdf-shape";
};

export type FormControlKind = "checkbox" | "textfield" | "hline";

export type FormElement = DocElementBase & {
	type: "form";
	control: FormControlKind;
	checked?: boolean;
	label?: string;
	value?: string;
};

/** Non-interactive page background raster from PDF import / blank page. */
export type PageUnderlay = {
	assetId: string;
	width: number;
	height: number;
};

export type DocElement =
	| TextElement
	| ImageElement
	| MathElement
	| ShapeElement
	| FormElement;

export type DocumentPage = {
	id: string;
	order: number;
	pageGroupId?: string;
	underlay?: PageUnderlay;
};

export type ElementGroup = {
	id: string;
	elementIds: string[];
};

export type PageGroup = {
	id: string;
	pageIds: string[];
};

export type DocumentAsset = {
	id: string;
	mime: string;
	/** Human label (filename); bytes live in IndexedDB separately. */
	name: string;
	byteLength: number;
};

export type PagesSourceKind =
	| "blank"
	| "pdf"
	| "docx"
	| "pptx"
	| "doc"
	| "ppt"
	| "txt"
	| "md";

export type DocumentModel = {
	id: string;
	version: 1;
	kind: "pages";
	title: string;
	createdAt: string;
	updatedAt: string;
	pageSize: DocumentPageSize;
	pages: DocumentPage[];
	elements: DocElement[];
	groups: ElementGroup[];
	pageGroups: PageGroup[];
	assets: DocumentAsset[];
	/** @deprecated use sourceAssetId */
	sourcePdfAssetId?: string;
	sourceAssetId?: string;
	sourceKind?: PagesSourceKind;
	sourceFileName?: string;
	/** Cloud file this local copy was opened from (save-back). */
	remoteSource?: DocumentRemoteSource;
	/** Explicit marker: this document is edited on-device only. */
	processingLocale: "browser-local";
};

export type DocumentListItem = {
	id: string;
	kind?: LocalRecordKind;
	title: string;
	updatedAt: string;
	pageCount: number;
	unitCount?: number;
	sourceName?: string;
};

export type EditorTool =
	| "select"
	| "text"
	| "image"
	| "checkbox"
	| "textfield"
	| "hline"
	| "rect"
	| "ellipse"
	| "line"
	| "pencil";
