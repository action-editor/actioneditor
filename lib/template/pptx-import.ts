/**
 * Open a PowerPoint as a video, in the browser. The pieces the editor's import dialog and the Sources buttons share:
 *
 *   - asking for an import: a window event the editor's dialog listens for,
 *     or, on a page without the editor, a link into it that carries the file
 *     (`/app/media?pptxImport=1&…`; the media page keeps the query on its way
 *     into the editor, which reads it once and takes it off the address)
 *   - cropping a picture before it is stored (the editor keeps no crop)
 *   - running the conversion with a `store` that keeps each file once, however
 *     many slides draw it (a logo on the master is on every slide)
 *
 * Where files go is the caller's: a signed-in editor uploads them to the
 * person's storage, a guest's keeps them on this computer.
 */

import { type PptxScenes, parsePptxScenes } from "@/lib/doc-parse/pptx-scene";
import reportCopy from "@/lib/i18n/messages/en/pptxImport.json";
import {
	defaultVideoSize,
	fontFace,
	type PptxAssetRequest,
	type PptxImportNote,
	type PptxImportResult,
	type PptxTextMeasure,
	type PptxToEditOptions,
	pptxScenesToEdit,
} from "@/lib/template/pptx-to-template";

/* ------------------------------------------------------------------ */
/*  Measuring text as the editor draws it                              */
/* ------------------------------------------------------------------ */

/**
 * A canvas text measurer for the import, once the deck's fonts are loaded (as
 * the editor loads them to draw). A font this page cannot load measures as
 * null, and the import falls back to its estimate: measuring the fallback face
 * would place text for a font the editor may yet draw. Null outside a browser.
 */
export async function browserTextMeasure(deck: Pick<PptxScenes, "fonts">, timeoutMs = 4000): Promise<PptxTextMeasure | null> {
	if (typeof document === "undefined") return null;
	const ctx = document.createElement("canvas").getContext("2d");
	if (!ctx) return null;
	const families = [...new Set(deck.fonts.map((f) => fontFace(f).family))];
	try {
		const { ensureWebFonts } = await import("@/lib/fonts/web-fonts");
		await ensureWebFonts(families, { weights: [400, 700], timeoutMs });
	} catch {
		/* measured where the page has the font already, estimated elsewhere */
	}
	const probe = "mmmmmmmmmlli WQ@#";
	const widthIn = (font: string) => {
		ctx.font = font;
		return ctx.measureText(probe).width;
	};
	const known = new Map<string, boolean>();
	const usable = (family: string, weight: number, italic: boolean) => {
		const key = `${italic ? "italic " : ""}${weight} 100px "${family}"`;
		let ok = known.get(key);
		if (ok === undefined) {
			// The family draws here if it changes a fallback's width.
			ok = widthIn(`${key}, monospace`) !== widthIn(`${italic ? "italic " : ""}${weight} 100px monospace`) || widthIn(`${key}, serif`) !== widthIn(`${italic ? "italic " : ""}${weight} 100px serif`);
			known.set(key, ok);
		}
		return ok;
	};
	return (text, font, sizePt) => {
		if (!usable(font.family, font.weight, font.italic)) return null;
		ctx.font = `${font.italic ? "italic " : ""}${font.weight} 100px "${font.family}"`;
		return (ctx.measureText(text).width / 100) * sizePt;
	};
}

/* ------------------------------------------------------------------ */
/*  Asking for an import                                               */
/* ------------------------------------------------------------------ */

/** A deck in Sources or My Files, as the Sources lists describe a file. */
export type PptxSourceRef = {
	name: string;
	url?: string;
	fileId?: string;
	provider?: string;
	sourceId?: string;
	contentType?: string;
};

/** What the dialog is asked to open: a file in hand, a file in Sources, or nothing yet (it asks for one). */
export type PptxImportRequest = { file?: File; source?: PptxSourceRef };

export const PPTX_IMPORT_EVENT = "ae:pptx-import";

/** Set while an editor's import dialog is listening on this page. */
const READY_FLAG = "__aePptxImportReady";

export function markPptxImportReady(ready: boolean): void {
	if (typeof window === "undefined") return;
	(window as unknown as Record<string, unknown>)[READY_FLAG] = ready || undefined;
}

export function pptxImportReady(): boolean {
	return typeof window !== "undefined" && Boolean((window as unknown as Record<string, unknown>)[READY_FLAG]);
}

/** A .pptx (not the old binary .ppt, which the reader cannot open). */
export function isPptxFile(name: string, contentType?: string): boolean {
	if (/\.pptx$/i.test(name.trim())) return true;
	return (contentType ?? "").toLowerCase() === "application/vnd.openxmlformats-officedocument.presentationml.presentation";
}

/** Whether a Sources file can be fetched for an import. */
export function canImportPptxSource(source: PptxSourceRef): boolean {
	if (!isPptxFile(source.name, source.contentType)) return false;
	if (source.provider === "Local") return Boolean(source.fileId);
	return Boolean(source.url?.trim());
}

const QUERY_KEYS = {
	flag: "pptxImport",
	name: "pptxName",
	url: "pptxUrl",
	fileId: "pptxFileId",
	provider: "pptxProvider",
	sourceId: "pptxSourceId",
	contentType: "pptxType",
} as const;

/** The query that carries a Sources deck into the editor. */
export function pptxImportQuery(source: PptxSourceRef): string {
	const qs = new URLSearchParams();
	qs.set(QUERY_KEYS.flag, "1");
	qs.set(QUERY_KEYS.name, source.name);
	if (source.url) qs.set(QUERY_KEYS.url, source.url);
	if (source.fileId) qs.set(QUERY_KEYS.fileId, source.fileId);
	if (source.provider) qs.set(QUERY_KEYS.provider, source.provider);
	if (source.sourceId) qs.set(QUERY_KEYS.sourceId, source.sourceId);
	if (source.contentType) qs.set(QUERY_KEYS.contentType, source.contentType);
	return qs.toString();
}

/**
 * The deck an editor address asks to import, and the address without it. The
 * editor takes the query along when it opens another template, so it has to
 * come off once read or the new template would import the deck again.
 */
export function takePptxImportFromSearch(search: string): { source: PptxSourceRef | null; rest: string } {
	const params = new URLSearchParams(search);
	if (params.get(QUERY_KEYS.flag) !== "1") return { source: null, rest: search };
	const get = (k: string) => params.get(k)?.trim() || undefined;
	const name = get(QUERY_KEYS.name);
	const source: PptxSourceRef | null = name
		? {
				name,
				url: get(QUERY_KEYS.url),
				fileId: get(QUERY_KEYS.fileId),
				provider: get(QUERY_KEYS.provider),
				sourceId: get(QUERY_KEYS.sourceId),
				contentType: get(QUERY_KEYS.contentType),
			}
		: null;
	for (const k of Object.values(QUERY_KEYS)) params.delete(k);
	const rest = params.toString();
	return { source: source && canImportPptxSource(source) ? source : null, rest: rest ? `?${rest}` : "" };
}

/**
 * Ask for an import: the dialog on this page when an editor is open, else the
 * editor, by way of the media page, with the deck in the address.
 */
export function requestPptxImport(request: PptxImportRequest = {}): void {
	if (typeof window === "undefined") return;
	if (pptxImportReady()) {
		window.dispatchEvent(new CustomEvent<PptxImportRequest>(PPTX_IMPORT_EVENT, { detail: request }));
		return;
	}
	if (request.source) window.location.assign(`/app/media?${pptxImportQuery(request.source)}`);
}

/* ------------------------------------------------------------------ */
/*  Files                                                              */
/* ------------------------------------------------------------------ */

const MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	webp: "image/webp",
	svg: "image/svg+xml",
	tif: "image/tiff",
	tiff: "image/tiff",
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	wmv: "video/x-ms-wmv",
	avi: "video/x-msvideo",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	wav: "audio/wav",
	wma: "audio/x-ms-wma",
	ogg: "audio/ogg",
};

export function mimeForMediaPath(path: string, kind: PptxAssetRequest["kind"]): string {
	const ext = (path.split(".").pop() ?? "").toLowerCase();
	return MIME_BY_EXT[ext] ?? (kind === "picture" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg");
}

function extOf(mime: string, path: string): string {
	const fromPath = (path.split(".").pop() ?? "").toLowerCase();
	if (fromPath && MIME_BY_EXT[fromPath] === mime) return fromPath;
	const hit = Object.entries(MIME_BY_EXT).find(([, m]) => m === mime);
	return hit?.[0] ?? "bin";
}

function safeName(name: string): string {
	return name.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80) || "slide item";
}

/**
 * A picture cut to its crop, as PNG, with its size. Crop fractions below 0
 * (PowerPoint's "fill" padding) are taken as 0. Where the browser cannot
 * decode or draw it (Node, an SVG it will not rasterise), the picture comes
 * back whole and `cropped` is false.
 */
export async function cropPicture(
	blob: Blob,
	crop: PptxAssetRequest["crop"],
	shape: PptxAssetRequest["shape"] = null,
): Promise<{ blob: Blob; cropped: boolean; width: number; height: number }> {
	const whole = { blob, cropped: false, width: 0, height: 0 };
	if (typeof createImageBitmap !== "function") return whole;
	let bitmap: ImageBitmap;
	try {
		bitmap = await createImageBitmap(blob);
	} catch {
		return whole;
	}
	try {
		const w = bitmap.width;
		const h = bitmap.height;
		const none = { left: 0, top: 0, right: 0, bottom: 0 };
		const cut = crop ?? none;
		const c = (v: number) => Math.min(0.99, Math.max(0, v));
		const sx = Math.round(w * c(cut.left));
		const sy = Math.round(h * c(cut.top));
		const sw = Math.max(1, Math.round(w * (1 - c(cut.left) - c(cut.right))));
		const sh = Math.max(1, Math.round(h * (1 - c(cut.top) - c(cut.bottom))));
		if (!shape && sx === 0 && sy === 0 && sw === w && sh === h) return { ...whole, width: w, height: h };
		// The crop, then (for a round or curved frame) everything outside the outline left transparent.
		const draw = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
			if (shape && typeof Path2D === "function") {
				const outline = new Path2D();
				const fx = (sw / shape.width) * shape.scaleX;
				const fy = (sh / shape.height) * shape.scaleY;
				outline.addPath(new Path2D(shape.d), { a: fx, b: 0, c: 0, d: fy, e: 0, f: 0 });
				ctx.clip(outline, "evenodd");
			}
			ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
		};
		let out: Blob | null = null;
		if (typeof OffscreenCanvas === "function") {
			const canvas = new OffscreenCanvas(sw, sh);
			const ctx = canvas.getContext("2d");
			if (ctx) draw(ctx);
			out = await canvas.convertToBlob({ type: "image/png" });
		} else if (typeof document !== "undefined") {
			const canvas = document.createElement("canvas");
			canvas.width = sw;
			canvas.height = sh;
			const ctx = canvas.getContext("2d");
			if (ctx) draw(ctx);
			out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		}
		return out ? { blob: out, cropped: true, width: sw, height: sh } : { ...whole, width: w, height: h };
	} catch {
		return whole;
	} finally {
		bitmap.close();
	}
}

/* ------------------------------------------------------------------ */
/*  Running an import                                                  */
/* ------------------------------------------------------------------ */

/** One file to keep: where it goes is the store's business. */
export type PptxStoredFile = {
	blob: Blob;
	filename: string;
	contentType: string;
	kind: PptxAssetRequest["kind"];
	/** Pixels, for pictures the browser could decode; else 0. */
	width: number;
	height: number;
};

/** Keeps one file and answers its address, or null when it could not. */
export type PptxStore = (file: PptxStoredFile) => Promise<string | null>;

export type PptxImportProgress =
	| { phase: "reading"; slide: number; total: number }
	| { phase: "building"; slide: number; total: number }
	| { phase: "storing"; stored: number };

export async function readPptxDeck(
	bytes: Uint8Array | ArrayBuffer,
	onProgress?: (p: PptxImportProgress) => void,
): Promise<PptxScenes> {
	return parsePptxScenes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {
		onSlide: (index: number, total: number) => onProgress?.({ phase: "reading", slide: index + 1, total }),
	});
}

/** The deck as a template, every file it draws kept once through `store`. */
export async function convertPptxDeck(
	deck: PptxScenes,
	options: Omit<PptxToEditOptions, "assetUrl" | "onSlide"> & {
		store: PptxStore;
		onProgress?: (p: PptxImportProgress) => void;
	},
): Promise<PptxImportResult & { stored: number }> {
	const kept = new Map<string, Promise<string | null>>();
	let stored = 0;
	const keep = async (req: PptxAssetRequest): Promise<string | null> => {
		const mime = mimeForMediaPath(req.path, req.kind);
		const original = new Blob([req.bytes as BlobPart], { type: mime });
		const picture = req.kind === "picture" ? await cropPicture(original, req.crop, req.shape ?? null) : null;
		const blob = picture?.blob ?? original;
		const type = picture?.cropped ? "image/png" : mime;
		const filename = `${safeName(req.name)}.${extOf(type, req.path)}`;
		const url = await options.store({
			blob,
			filename,
			contentType: type,
			kind: req.kind,
			width: picture?.width ?? 0,
			height: picture?.height ?? 0,
		});
		if (url) {
			stored += 1;
			options.onProgress?.({ phase: "storing", stored });
		}
		return url;
	};
	const { store: _store, onProgress, ...rest } = options;
	const measureText = rest.measureText ?? (await browserTextMeasure(deck)) ?? undefined;
	const result = await pptxScenesToEdit(deck, {
		...rest,
		measureText,
		onSlide: (index, total) => onProgress?.({ phase: "building", slide: index + 1, total }),
		assetUrl: (req) => {
			const key = `${req.path}|${req.crop ? [req.crop.left, req.crop.top, req.crop.right, req.crop.bottom].join(",") : ""}|${req.shape ? `${req.shape.d}@${req.shape.width}x${req.shape.height}` : ""}`;
			let hit = kept.get(key);
			if (!hit) {
				hit = keep(req);
				kept.set(key, hit);
			}
			return hit;
		},
	});
	return { ...result, stored };
}

/** The template's name for a deck file: its name without the extension. */
export function templateNameForDeck(fileName: string): string {
	return fileName.replace(/\.pptx$/i, "").trim() || "PowerPoint";
}

/* ------------------------------------------------------------------ */
/*  Sizes and downloads (the dialog and editor_import_pptx)            */
/* ------------------------------------------------------------------ */

export type PptxSizeChoice = "deck" | "landscape" | "vertical" | "square";

export const PPTX_SIZE_CHOICES: readonly PptxSizeChoice[] = ["deck", "landscape", "vertical", "square"];

const FIXED_SIZES: Record<Exclude<PptxSizeChoice, "deck">, { width: number; height: number }> = {
	landscape: { width: 1920, height: 1080 },
	vertical: { width: 1080, height: 1920 },
	square: { width: 1080, height: 1080 },
};

/** The video size for a choice: "deck" follows the slide shape (defaultVideoSize). */
export function pptxVideoSize(deck: { width: number; height: number }, choice: PptxSizeChoice): { width: number; height: number } {
	return choice === "deck" ? defaultVideoSize(deck) : FIXED_SIZES[choice];
}

/** Where to download a Sources deck from: its own link. */
export async function pptxDownloadUrl(source: PptxSourceRef): Promise<string> {
	const url = source.url?.trim();
	if (!url) throw new Error(`No download link for ${source.name}`);
	return url;
}

/** A deck from Sources, or any address the page may read. */
export async function downloadPptx(source: PptxSourceRef): Promise<Uint8Array> {
	const res = await fetch(await pptxDownloadUrl(source), { credentials: "omit" });
	if (!res.ok) throw new Error(`Could not download ${source.name} (${res.status})`);
	return new Uint8Array(await res.arrayBuffer());
}

/** A report note as the dialog shows it, in English (editor_import_pptx answers with these). */
export function pptxNoteLine(note: PptxImportNote): string {
	const item = note.item ?? "an item";
	const template = (reportCopy.notes as Record<string, string>)[note.code];
	if (!template) return `Slide ${note.slide}: ${item} (${note.code})`;
	return template.replace("{slide}", String(note.slide)).replace("{item}", item);
}
