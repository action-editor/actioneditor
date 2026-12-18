/**
 * PowerPoint (.pptx) read as scenes: every item on every slide, in drawing
 * order, with its place, size, rotation and style, so each one can become its
 * own editable clip.
 *
 * Runs in a browser, Node and Workers (JSZip + ./xml). Reads XML only; the
 * pictures and media files are read on request through `readMedia`, so a
 * picture-heavy deck is not held in memory twice.
 *
 * Positions are in points from the slide's top-left corner. Colours are
 * "#rrggbb" with a separate alpha (0–1).
 */
import { type PptxChart, readPptxChart } from "./pptx-chart";
import { parseXml, type XmlDocument, type XmlElement, type XmlNode } from "./xml";

type Bytes = ArrayBuffer | Uint8Array;

/* ------------------------------------------------------------------ */
/*  Output types                                                       */
/* ------------------------------------------------------------------ */

export type PptxColor = { color: string; alpha: number };

export type PptxFill =
	| { type: "none" }
	| { type: "solid"; color: string; alpha: number }
	| {
			type: "gradient";
			/** Degrees, 0 = left to right, clockwise. */
			angle: number;
			stops: { position: number; color: string; alpha: number }[];
			/**
			 * A path gradient (`a:path`): the first stop at the focus, the last at the
			 * edge. `focus` is the centre of `a:fillToRect` as a share of the box.
			 */
			radial?: { path: "circle" | "rect" | "shape"; focus: { x: number; y: number } };
	  }
	| { type: "picture"; media: string };

export type PptxLineEnd = "none" | "triangle" | "arrow" | "stealth" | "diamond" | "oval";

export type PptxLine = {
	color: string;
	alpha: number;
	/** Points. */
	width: number;
	dash: string | null;
	headEnd: PptxLineEnd;
	tailEnd: PptxLineEnd;
};

export type PptxTransform = {
	x: number;
	y: number;
	width: number;
	height: number;
	/** Degrees clockwise. */
	rotation: number;
	flipH: boolean;
	flipV: boolean;
};

export type PptxGeometry =
	| {
			type: "preset";
			/** OOXML preset name: rect, roundRect, ellipse, triangle, line, rightArrow, star5… */
			name: string;
			/** Adjust values as given (`adj`, `adj1`…), in 1/100000ths. */
			adjust: Record<string, number>;
	  }
	| {
			type: "path";
			/** SVG path data in the box's own units (viewBox 0 0 width height). */
			d: string;
			width: number;
			height: number;
			/** Paths the deck draws as outline only (`fill="none"`): an icon's strokes. */
			lineOnly?: string;
			/** Paths the deck fills without an outline (`stroke="0"`). */
			fillOnly?: string;
	  };

export type PptxRun = {
	text: string;
	font: string;
	/** Points, autofit scale applied. */
	size: number;
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	allCaps: boolean;
	color: string;
	alpha: number;
	/** A colour behind the run's words (`a:highlight`), when it has one. */
	highlight?: string;
};

export type PptxParagraph = {
	runs: PptxRun[];
	/** 0-based outline level. */
	level: number;
	align: "left" | "center" | "right" | "justify";
	/** The bullet as shown ("•", "1.", "a)"), or null. */
	bullet: string | null;
	/** Line spacing as a multiple (1 = single), when given as a percentage. */
	lineSpacing: number | null;
	/** Line spacing in points, when given exactly. */
	lineSpacingPoints: number | null;
	spaceBefore: number;
	spaceAfter: number;
	/** Left margin of the text, points. */
	indent: number;
	/** Where the first line starts, from `indent`, points: negative hangs the bullet left of the text. */
	firstIndent?: number;
	/** The bullet's own colour (`a:buClr`), when it does not follow the text's. */
	bulletColor?: string;
	/** The bullet's own size, points (`a:buSzPts`, or `a:buSzPct` of the first run's), when it does not follow the text's. */
	bulletSize?: number;
	/** A heavy box-drawing dash (╸ ━), drawn as a bold hyphen since web fonts lack it. */
	bulletBold?: boolean;
	/** Size of an empty paragraph's line, points. */
	emptySize: number;
};

export type PptxTextBody = {
	paragraphs: PptxParagraph[];
	anchor: "top" | "middle" | "bottom";
	/** Inner margins, points. */
	insets: { left: number; top: number; right: number; bottom: number };
	wrap: boolean;
	/** "vert", "vert270"…, or null for horizontal text. */
	vertical: string | null;
	/** WordArt's shape for the text (`a:prstTxWarp`, "textPlain" stretches it to fill the box), when it has one. */
	warp?: string;
};

type ItemBase = {
	/** The deck's own name for it ("Title 1", "Picture 3"). */
	name: string;
	/** Shape id, unique within its part. */
	id: string;
	transform: PptxTransform;
	/** Where it is drawn from: the slide itself, or its layout / master. */
	origin: "slide" | "layout" | "master";
	/** Placeholder type ("title", "body"…) when it is one. */
	placeholder: string | null;
	/** Names of the groups it sat in, outermost first. */
	groups: string[];
};

export type PptxShapeItem = ItemBase & {
	kind: "shape";
	geometry: PptxGeometry;
	fill: PptxFill;
	line: PptxLine | null;
	text: PptxTextBody | null;
	/** A connector (`p:cxnSp`) rather than a shape. */
	connector: boolean;
};

export type PptxPictureItem = ItemBase & {
	kind: "picture";
	/** Zip path of the picture, e.g. "ppt/media/image3.png". */
	media: string;
	/** Fractions (0–1) cut from each side. */
	crop: { left: number; top: number; right: number; bottom: number };
	alpha: number;
	/** Outline of the picture frame, or null. */
	line: PptxLine | null;
	/** The frame's shape (rect for most; ellipse for a round crop). */
	geometry: PptxGeometry;
	/** EMF / WMF and other formats a browser cannot draw. */
	browserCanShow: boolean;
};

export type PptxMediaItem = ItemBase & {
	kind: "media";
	mediaKind: "video" | "audio";
	/** Zip path of an embedded file, or null when only linked. */
	media: string | null;
	/** Address of a linked file, or null when embedded. */
	url: string | null;
	/** Zip path of the poster picture, or null. */
	poster: string | null;
};

export type PptxTableCell = {
	text: PptxTextBody | null;
	fill: PptxFill;
	colSpan: number;
	rowSpan: number;
	/** Covered by a neighbour's span: draw nothing. */
	merged: boolean;
	/** The cell's own border lines (`a:lnL`…), where it sets them. */
	borders?: { left: PptxLine | null; right: PptxLine | null; top: PptxLine | null; bottom: PptxLine | null };
};

export type PptxTableItem = ItemBase & {
	kind: "table";
	/** Column widths, points. */
	columns: number[];
	rows: { height: number; cells: PptxTableCell[] }[];
	/** The table takes its colours from a table style we do not read. */
	styled: boolean;
};

export type PptxFrameItem = ItemBase & {
	kind: "frame";
	frameKind: "chart" | "diagram" | "other";
	/** Zip path of the picture the deck keeps for it, or null. */
	fallback: string | null;
	/** A chart's data, when it is a kind the import draws (stage 5); else null. */
	chart: PptxChart | null;
};

export type PptxItem =
	| PptxShapeItem
	| PptxPictureItem
	| PptxMediaItem
	| PptxTableItem
	| PptxFrameItem;

export type PptxTransition = {
	/** OOXML element name: fade, push, wipe, cut, split… */
	type: string;
	durationMs: number;
};

export type PptxSlide = {
	/** 1-based, in the deck's order. */
	number: number;
	hidden: boolean;
	background: PptxFill;
	/** Back to front. */
	items: PptxItem[];
	notes: string;
	transition: PptxTransition | null;
	/** Auto-advance after this long, when set. */
	advanceAfterMs: number | null;
	/** The slide has PowerPoint animations (not imported). */
	hasAnimations: boolean;
};

export type PptxNoteCode =
	| "chart_picture"
	| "chart_left_out"
	| "diagram_picture"
	| "diagram_left_out"
	| "object_left_out"
	| "picture_format"
	| "shape_unread"
	| "table_style"
	| "linked_media"
	| "animations";

export type PptxNote = { slide: number; item: string | null; code: PptxNoteCode };

export type PptxScenes = {
	/** Slide size, points. */
	width: number;
	height: number;
	slides: PptxSlide[];
	/** Every font family the text uses, theme fonts resolved. */
	fonts: string[];
	/** What could not come in as itself. */
	notes: PptxNote[];
	/**
	 * The weight of each embedded family's bold face, by lowercased family name,
	 * when it is not 700. Google Slides embeds a family's heaviest face as its
	 * bold ("Red Hat Display" bold is the Black, 900), and PowerPoint draws bold
	 * text with it.
	 */
	boldWeights?: Record<string, number>;
	/** Every zip path an item refers to (pictures, fills, media, posters). */
	mediaPaths: string[];
	/** The bytes of one of `mediaPaths`, or null when the deck lacks it. */
	readMedia(path: string): Promise<Uint8Array | null>;
};

/* ------------------------------------------------------------------ */
/*  XML helpers                                                        */
/* ------------------------------------------------------------------ */

type El = XmlElement & { nodeName: string };

const ELEMENT_NODE = 1;

function children(el: XmlElement | XmlDocument | undefined | null, name?: string): El[] {
	const out: El[] = [];
	const nodes = (el as { childNodes?: ArrayLike<XmlNode> } | null | undefined)?.childNodes;
	if (!nodes) return out;
	for (let i = 0; i < nodes.length; i++) {
		const n = nodes[i] as El;
		if (n.nodeType !== ELEMENT_NODE) continue;
		if (!name || n.nodeName === name) out.push(n);
	}
	return out;
}

function child(el: XmlElement | XmlDocument | undefined | null, name: string): El | undefined {
	return children(el, name)[0];
}

/** Follows direct children by name: path(el, "p:spPr", "a:xfrm"). */
function path(el: XmlElement | XmlDocument | undefined | null, ...names: string[]): El | undefined {
	let cur: XmlElement | XmlDocument | undefined | null = el;
	for (const n of names) {
		cur = child(cur, n);
		if (!cur) return undefined;
	}
	return cur as El;
}

function first(el: XmlElement | XmlDocument | undefined | null, name: string): El | undefined {
	return (el?.getElementsByTagName(name)[0] as El | undefined) ?? undefined;
}

function attrNum(el: XmlElement | undefined, name: string): number | null {
	const v = el?.getAttribute(name);
	if (v == null || v === "") return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

function attrBool(el: XmlElement | undefined, name: string): boolean | null {
	const v = el?.getAttribute(name);
	if (v == null) return null;
	return v === "1" || v === "true";
}

/** Local name without the prefix ("p:fade" → "fade"). */
function localName(el: El): string {
	const i = el.nodeName.indexOf(":");
	return i >= 0 ? el.nodeName.slice(i + 1) : el.nodeName;
}

const EMU_PER_PT = 12700;
const emuToPt = (emu: number) => emu / EMU_PER_PT;
const DEFAULT_SLIDE_W_PT = 720;
const DEFAULT_SLIDE_H_PT = 540;

/* ------------------------------------------------------------------ */
/*  Package: parts and relationships                                   */
/* ------------------------------------------------------------------ */

type Zip = {
	files: Record<string, unknown>;
	file(path: string): { async(type: "string"): Promise<string>; async(type: "uint8array"): Promise<Uint8Array> } | null;
};

type Rel = { type: string; target: string; external: boolean };

type Part = {
	path: string;
	doc: XmlDocument;
	rels: Map<string, Rel>;
};

function dirOf(p: string): string {
	const i = p.lastIndexOf("/");
	return i >= 0 ? p.slice(0, i) : "";
}

/** Resolves a relationship target against the part's folder ("../media/a.png"). */
export function resolvePartPath(fromPart: string, target: string): string {
	if (target.startsWith("/")) return target.slice(1);
	const parts = dirOf(fromPart).split("/").filter(Boolean);
	for (const seg of target.split("/")) {
		if (seg === "..") parts.pop();
		else if (seg && seg !== ".") parts.push(seg);
	}
	return parts.join("/");
}

function relsPathOf(partPath: string): string {
	const dir = dirOf(partPath);
	const name = partPath.slice(dir.length ? dir.length + 1 : 0);
	return `${dir ? `${dir}/` : ""}_rels/${name}.rels`;
}

async function readRels(zip: Zip, partPath: string): Promise<Map<string, Rel>> {
	const rels = new Map<string, Rel>();
	const xml = await zip.file(relsPathOf(partPath))?.async("string");
	if (!xml) return rels;
	const doc = await parseXml(xml);
	const list = doc.getElementsByTagName("Relationship");
	for (let i = 0; i < list.length; i++) {
		const r = list[i]!;
		const id = r.getAttribute("Id");
		const target = r.getAttribute("Target");
		if (!id || !target) continue;
		const external = r.getAttribute("TargetMode") === "External";
		rels.set(id, {
			type: (r.getAttribute("Type") ?? "").split("/").pop() ?? "",
			target: external ? target : resolvePartPath(partPath, target),
			external,
		});
	}
	return rels;
}

async function readPart(zip: Zip, partPath: string): Promise<Part | null> {
	const xml = await zip.file(partPath)?.async("string");
	if (!xml) return null;
	return { path: partPath, doc: await parseXml(xml), rels: await readRels(zip, partPath) };
}

function relOfType(part: Part, type: string): Rel | undefined {
	for (const r of part.rels.values()) if (r.type === type) return r;
	return undefined;
}

/* ------------------------------------------------------------------ */
/*  Theme and colour                                                   */
/* ------------------------------------------------------------------ */

type Theme = {
	colors: Record<string, string>;
	majorFont: string;
	minorFont: string;
	/** Line widths (points) of the theme's line styles 1–3. */
	lineWidths: number[];
};

const DEFAULT_THEME: Theme = {
	colors: {
		dk1: "#000000",
		lt1: "#ffffff",
		dk2: "#44546a",
		lt2: "#e7e6e6",
		accent1: "#4472c4",
		accent2: "#ed7d31",
		accent3: "#a5a5a5",
		accent4: "#ffc000",
		accent5: "#5b9bd5",
		accent6: "#70ad47",
		hlink: "#0563c1",
		folHlink: "#954f72",
	},
	majorFont: "Calibri Light",
	minorFont: "Calibri",
	lineWidths: [0.75, 1.5, 2.25],
};

const DEFAULT_CLR_MAP: Record<string, string> = {
	bg1: "lt1",
	tx1: "dk1",
	bg2: "lt2",
	tx2: "dk2",
	accent1: "accent1",
	accent2: "accent2",
	accent3: "accent3",
	accent4: "accent4",
	accent5: "accent5",
	accent6: "accent6",
	hlink: "hlink",
	folHlink: "folHlink",
};

const PRESET_COLORS: Record<string, string> = {
	black: "#000000",
	white: "#ffffff",
	red: "#ff0000",
	green: "#008000",
	blue: "#0000ff",
	yellow: "#ffff00",
	gray: "#808080",
	grey: "#808080",
	orange: "#ffa500",
	purple: "#800080",
};

function parseTheme(doc: XmlDocument | undefined): Theme {
	if (!doc) return DEFAULT_THEME;
	const colors: Record<string, string> = { ...DEFAULT_THEME.colors };
	const scheme = first(doc, "a:clrScheme");
	for (const c of children(scheme)) {
		const v = child(c, "a:srgbClr")?.getAttribute("val") ?? child(c, "a:sysClr")?.getAttribute("lastClr");
		if (v && /^[0-9a-f]{6}$/i.test(v)) colors[localName(c)] = `#${v.toLowerCase()}`;
	}
	const major = path(first(doc, "a:majorFont"), "a:latin")?.getAttribute("typeface");
	const minor = path(first(doc, "a:minorFont"), "a:latin")?.getAttribute("typeface");
	const lineWidths = children(first(doc, "a:lnStyleLst"), "a:ln").map((ln) => emuToPt(attrNum(ln, "w") ?? 9525));
	return {
		colors,
		majorFont: major || DEFAULT_THEME.majorFont,
		minorFont: minor || DEFAULT_THEME.minorFont,
		lineWidths: lineWidths.length ? lineWidths : DEFAULT_THEME.lineWidths,
	};
}

type Ctx = {
	theme: Theme;
	clrMap: Record<string, string>;
};

function hexToRgb(hex: string): [number, number, number] {
	const n = Number.parseInt(hex.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
	const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
	return `#${c(r)}${c(g)}${c(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
	r /= 255;
	g /= 255;
	b /= 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h = 0;
	if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
	else if (max === g) h = (b - r) / d + 2;
	else h = (r - g) / d + 4;
	return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	if (s === 0) return [l * 255, l * 255, l * 255];
	const hue = (p: number, q: number, t: number) => {
		let x = t;
		if (x < 0) x += 1;
		if (x > 1) x -= 1;
		if (x < 1 / 6) return p + (q - p) * 6 * x;
		if (x < 1 / 2) return q;
		if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}

/** Applies lumMod / lumOff / tint / shade / alpha children of a colour element. */
function applyModifiers(hex: string, el: El): PptxColor {
	let [r, g, b] = hexToRgb(hex);
	let alpha = 1;
	for (const m of children(el)) {
		const val = (attrNum(m, "val") ?? 100000) / 100000;
		switch (localName(m)) {
			case "lumMod":
			case "lumOff": {
				const [h, s, l] = rgbToHsl(r, g, b);
				const nl = localName(m) === "lumMod" ? l * val : l + val;
				[r, g, b] = hslToRgb(h, s, Math.max(0, Math.min(1, nl)));
				break;
			}
			case "tint":
				r += (255 - r) * (1 - val);
				g += (255 - g) * (1 - val);
				b += (255 - b) * (1 - val);
				break;
			case "shade":
				r *= val;
				g *= val;
				b *= val;
				break;
			case "hueOff":
			case "hueMod":
			case "satOff":
			case "satMod": {
				// SmartArt colours its steps this way: accent4 turned by hueOff for the next one.
				const raw = attrNum(m, "val") ?? 0;
				let [h, s, l] = rgbToHsl(r, g, b);
				const kind = localName(m);
				if (kind === "hueOff") h = (((h + raw / 60000 / 360) % 1) + 1) % 1;
				else if (kind === "hueMod") h = (((h * val) % 1) + 1) % 1;
				else if (kind === "satOff") s = Math.max(0, Math.min(1, s + raw / 100000));
				else s = Math.max(0, Math.min(1, s * val));
				[r, g, b] = hslToRgb(h, s, l);
				break;
			}
			case "alpha":
				alpha = val;
				break;
			case "alphaOff":
				alpha = Math.max(0, Math.min(1, alpha + (attrNum(m, "val") ?? 0) / 100000));
				break;
			case "alphaMod":
				alpha = Math.max(0, Math.min(1, alpha * val));
				break;
		}
	}
	return { color: rgbToHex(r, g, b), alpha };
}

/**
 * The colour inside a fill-like element (a:solidFill, a:fgClr, a:gs, a style
 * ref…): its first colour child. `placeholder` stands in for phClr.
 */
function readColor(el: El | undefined, ctx: Ctx, placeholder?: PptxColor | null): PptxColor | null {
	if (!el) return null;
	for (const c of children(el)) {
		const kind = localName(c);
		let base: string | null = null;
		if (kind === "srgbClr") {
			const v = c.getAttribute("val");
			if (v) base = `#${v.toLowerCase()}`;
		} else if (kind === "schemeClr") {
			const v = c.getAttribute("val") ?? "";
			if (v === "phClr") {
				if (!placeholder) return null;
				const mod = applyModifiers(placeholder.color, c);
				return { color: mod.color, alpha: mod.alpha * placeholder.alpha };
			}
			const mapped = ctx.clrMap[v] ?? v;
			base = ctx.theme.colors[mapped] ?? null;
		} else if (kind === "sysClr") {
			const v = c.getAttribute("lastClr");
			base = v ? `#${v.toLowerCase()}` : c.getAttribute("val") === "window" ? "#ffffff" : "#000000";
		} else if (kind === "prstClr") {
			base = PRESET_COLORS[c.getAttribute("val") ?? ""] ?? null;
		} else if (kind === "scrgbClr") {
			const pct = (n: string) => ((attrNum(c, n) ?? 0) / 100000) * 255;
			base = rgbToHex(pct("r"), pct("g"), pct("b"));
		} else if (kind === "hslClr") {
			const h = (attrNum(c, "hue") ?? 0) / 21600000;
			const s = (attrNum(c, "sat") ?? 0) / 100000;
			const l = (attrNum(c, "lum") ?? 0) / 100000;
			base = rgbToHex(...hslToRgb(h, s, l));
		}
		if (base) return applyModifiers(base, c);
	}
	return null;
}

/* ------------------------------------------------------------------ */
/*  Fills and lines                                                    */
/* ------------------------------------------------------------------ */

const FILL_TAGS = ["a:noFill", "a:solidFill", "a:gradFill", "a:blipFill", "a:pattFill", "a:grpFill"];

function fillElementOf(props: El | undefined): El | undefined {
	for (const c of children(props)) if (FILL_TAGS.includes(c.nodeName)) return c;
	return undefined;
}

type FillScope = { ctx: Ctx; part: Part; groupFill: PptxFill | null; media: Set<string> };

function readFill(el: El | undefined, scope: FillScope, placeholder?: PptxColor | null): PptxFill | null {
	if (!el) return null;
	switch (el.nodeName) {
		case "a:noFill":
			return { type: "none" };
		case "a:solidFill": {
			const c = readColor(el, scope.ctx, placeholder);
			return c ? { type: "solid", color: c.color, alpha: c.alpha } : null;
		}
		case "a:gradFill": {
			const stops = children(path(el, "a:gsLst"), "a:gs")
				.map((gs) => {
					const c = readColor(gs, scope.ctx, placeholder);
					return c ? { position: (attrNum(gs, "pos") ?? 0) / 100000, color: c.color, alpha: c.alpha } : null;
				})
				.filter((s): s is NonNullable<typeof s> => s !== null)
				.sort((a, b) => a.position - b.position);
			if (stops.length === 0) return null;
			if (stops.length === 1) return { type: "solid", color: stops[0]!.color, alpha: stops[0]!.alpha };
			const angle = (attrNum(child(el, "a:lin"), "ang") ?? 0) / 60000;
			const pathEl = child(el, "a:path");
			if (pathEl) {
				const kind = pathEl.getAttribute("path");
				const rect = child(pathEl, "a:fillToRect");
				// Insets from each side, in thousandths of a percent or as "50%".
				const inset = (n: string) => {
					const v = rect?.getAttribute(n);
					if (!v) return 0;
					return v.endsWith("%") ? Number.parseFloat(v) / 100 : Number(v) / 100000;
				};
				const focus = { x: (inset("l") + 1 - inset("r")) / 2, y: (inset("t") + 1 - inset("b")) / 2 };
				const ok = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);
				return {
					type: "gradient",
					angle,
					stops,
					radial: { path: kind === "rect" ? "rect" : kind === "shape" ? "shape" : "circle", focus: { x: ok(focus.x), y: ok(focus.y) } },
				};
			}
			return { type: "gradient", angle, stops };
		}
		case "a:blipFill": {
			const media = blipMedia(el, scope.part);
			if (!media) return null;
			scope.media.add(media);
			return { type: "picture", media };
		}
		case "a:pattFill": {
			const c = readColor(child(el, "a:fgClr"), scope.ctx, placeholder);
			return c ? { type: "solid", color: c.color, alpha: c.alpha } : null;
		}
		case "a:grpFill":
			return scope.groupFill;
	}
	return null;
}

function blipMedia(blipFill: El, part: Part): string | null {
	const blip = child(blipFill, "a:blip");
	const id = blip?.getAttribute("r:embed");
	const rel = id ? part.rels.get(id) : undefined;
	return rel && !rel.external ? rel.target : null;
}

function lineEnd(el: El | undefined): PptxLineEnd {
	const t = el?.getAttribute("type");
	return t === "triangle" || t === "arrow" || t === "stealth" || t === "diamond" || t === "oval" ? t : "none";
}

/** The outline: the shape's own `a:ln`, filled in from its style's `lnRef`. */
function readLine(spPr: El | undefined, style: El | undefined, ctx: Ctx): PptxLine | null {
	const ln = child(spPr, "a:ln");
	const lnRef = child(style, "a:lnRef");
	const refIdx = attrNum(lnRef, "idx") ?? 0;
	const refColor = refIdx > 0 ? readColor(lnRef, ctx) : null;
	if (child(ln, "a:noFill")) return null;
	const fill = child(ln, "a:solidFill") ?? child(ln, "a:gradFill");
	let color: PptxColor | null = null;
	if (fill?.nodeName === "a:solidFill") color = readColor(fill, ctx, refColor);
	else if (fill?.nodeName === "a:gradFill") color = readColor(children(path(fill, "a:gsLst"), "a:gs")[0], ctx, refColor);
	if (!color) color = refColor;
	if (!color) return null;
	const w = attrNum(ln, "w");
	const width = w != null ? emuToPt(w) : (ctx.theme.lineWidths[refIdx - 1] ?? 0.75);
	return {
		color: color.color,
		alpha: color.alpha,
		width,
		dash: child(ln, "a:prstDash")?.getAttribute("val") ?? null,
		headEnd: lineEnd(child(ln, "a:headEnd")),
		tailEnd: lineEnd(child(ln, "a:tailEnd")),
	};
}

/* ------------------------------------------------------------------ */
/*  Geometry                                                           */
/* ------------------------------------------------------------------ */

function readGeometry(spPr: El | undefined): PptxGeometry | null {
	const prst = child(spPr, "a:prstGeom");
	if (prst) {
		const adjust: Record<string, number> = {};
		for (const gd of children(path(prst, "a:avLst"), "a:gd")) {
			const m = /^val\s+(-?\d+)/.exec(gd.getAttribute("fmla") ?? "");
			const name = gd.getAttribute("name");
			if (m && name) adjust[name] = Number(m[1]);
		}
		return { type: "preset", name: prst.getAttribute("prst") ?? "rect", adjust };
	}
	const cust = child(spPr, "a:custGeom");
	if (cust) return customGeometry(cust);
	return { type: "preset", name: "rect", adjust: {} };
}

/**
 * A custom shape's outline as SVG path data. Coordinates are literal numbers
 * in the path's own w × h space; a path that uses guide formulas is not read
 * (null), and the caller reports it.
 */
function customGeometry(cust: El): PptxGeometry | null {
	const paths = children(path(cust, "a:pathLst"), "a:path");
	if (paths.length === 0) return null;
	const width = attrNum(paths[0], "w") ?? 0;
	const height = attrNum(paths[0], "h") ?? 0;
	if (!(width > 0 && height > 0)) return null;
	const both: string[] = [];
	const lineOnly: string[] = [];
	const fillOnly: string[] = [];
	const num = (el: El | undefined, n: string): number | null => {
		const v = el?.getAttribute(n);
		if (v == null) return null;
		const x = Number(v);
		return Number.isFinite(x) ? x : null;
	};
	for (const p of paths) {
		// Each path has its own w/h; scale it into the first path's space.
		const sx = width / (attrNum(p, "w") || width);
		const sy = height / (attrNum(p, "h") || height);
		const noFill = p.getAttribute("fill") === "none";
		const noLine = p.getAttribute("stroke") === "0" || p.getAttribute("stroke") === "false";
		if (noFill && noLine) continue;
		const segs = noFill ? lineOnly : noLine ? fillOnly : both;
		let cx = 0;
		let cy = 0;
		for (const cmd of children(p)) {
			const pts = children(cmd, "a:pt").map((pt) => [num(pt, "x"), num(pt, "y")] as const);
			if (pts.some(([x, y]) => x === null || y === null)) return null;
			const xy = pts.map(([x, y]) => [(x as number) * sx, (y as number) * sy] as const);
			switch (localName(cmd)) {
				case "moveTo":
					[cx, cy] = xy[0]!;
					segs.push(`M${fmt(cx)} ${fmt(cy)}`);
					break;
				case "lnTo":
					[cx, cy] = xy[0]!;
					segs.push(`L${fmt(cx)} ${fmt(cy)}`);
					break;
				case "cubicBezTo":
					if (xy.length < 3) return null;
					segs.push(`C${xy.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(" ")}`);
					[cx, cy] = xy[2]!;
					break;
				case "quadBezTo":
					if (xy.length < 2) return null;
					segs.push(`Q${xy.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(" ")}`);
					[cx, cy] = xy[1]!;
					break;
				case "arcTo": {
					const wR = num(cmd, "wR");
					const hR = num(cmd, "hR");
					const st = num(cmd, "stAng");
					const sw = num(cmd, "swAng");
					if (wR === null || hR === null || st === null || sw === null) return null;
					const rx = wR * sx;
					const ry = hR * sy;
					const a0 = (st / 60000) * (Math.PI / 180);
					const a1 = ((st + sw) / 60000) * (Math.PI / 180);
					const ox = cx - rx * Math.cos(a0);
					const oy = cy - ry * Math.sin(a0);
					const ex = ox + rx * Math.cos(a1);
					const ey = oy + ry * Math.sin(a1);
					const large = Math.abs(sw / 60000) > 180 ? 1 : 0;
					const sweep = sw > 0 ? 1 : 0;
					segs.push(`A${fmt(rx)} ${fmt(ry)} 0 ${large} ${sweep} ${fmt(ex)} ${fmt(ey)}`);
					[cx, cy] = [ex, ey];
					break;
				}
				case "close":
					segs.push("Z");
					break;
				default:
					return null;
			}
		}
	}
	if (!both.length && !lineOnly.length && !fillOnly.length) return null;
	return {
		type: "path",
		d: both.join(" "),
		width,
		height,
		...(lineOnly.length ? { lineOnly: lineOnly.join(" ") } : {}),
		...(fillOnly.length ? { fillOnly: fillOnly.join(" ") } : {}),
	};
}

function fmt(n: number): string {
	return String(Math.round(n * 100) / 100);
}

/* ------------------------------------------------------------------ */
/*  Transforms                                                         */
/* ------------------------------------------------------------------ */

/** A transform in EMU, before it is put into the slide's points. */
type Xfrm = { x: number; y: number; w: number; h: number; rot: number; flipH: boolean; flipV: boolean };

function readXfrm(xfrm: El | undefined): Xfrm | null {
	const off = child(xfrm, "a:off");
	const ext = child(xfrm, "a:ext");
	if (!off || !ext) return null;
	return {
		x: attrNum(off, "x") ?? 0,
		y: attrNum(off, "y") ?? 0,
		w: attrNum(ext, "cx") ?? 0,
		h: attrNum(ext, "cy") ?? 0,
		rot: (attrNum(xfrm, "rot") ?? 0) / 60000,
		flipH: attrBool(xfrm, "flipH") === true,
		flipV: attrBool(xfrm, "flipV") === true,
	};
}

/** A group: its box on the parent, and the child coordinate space it maps from. */
type GroupMap = { off: Xfrm; chX: number; chY: number; chW: number; chH: number };

function readGroupMap(grpSpPr: El | undefined): GroupMap | null {
	const xfrm = child(grpSpPr, "a:xfrm");
	const off = readXfrm(xfrm);
	if (!off) return null;
	const chOff = child(xfrm, "a:chOff");
	const chExt = child(xfrm, "a:chExt");
	return {
		off,
		chX: attrNum(chOff, "x") ?? off.x,
		chY: attrNum(chOff, "y") ?? off.y,
		chW: attrNum(chExt, "cx") || off.w || 1,
		chH: attrNum(chExt, "cy") || off.h || 1,
	};
}

/** Puts a child's transform into its group's parent space. */
function applyGroup(t: Xfrm, g: GroupMap): Xfrm {
	const sx = g.off.w / g.chW;
	const sy = g.off.h / g.chH;
	let x = g.off.x + (t.x - g.chX) * sx;
	let y = g.off.y + (t.y - g.chY) * sy;
	const w = t.w * sx;
	const h = t.h * sy;
	let rot = t.rot;
	let flipH = t.flipH;
	let flipV = t.flipV;
	const gcx = g.off.x + g.off.w / 2;
	const gcy = g.off.y + g.off.h / 2;
	let cx = x + w / 2;
	let cy = y + h / 2;
	if (g.off.flipH) {
		cx = 2 * gcx - cx;
		flipH = !flipH;
		rot = -rot;
	}
	if (g.off.flipV) {
		cy = 2 * gcy - cy;
		flipV = !flipV;
		rot = -rot;
	}
	if (g.off.rot) {
		const a = (g.off.rot * Math.PI) / 180;
		const dx = cx - gcx;
		const dy = cy - gcy;
		cx = gcx + dx * Math.cos(a) - dy * Math.sin(a);
		cy = gcy + dx * Math.sin(a) + dy * Math.cos(a);
		rot += g.off.rot;
	}
	x = cx - w / 2;
	y = cy - h / 2;
	return { x, y, w, h, rot: ((rot % 360) + 360) % 360, flipH, flipV };
}

function toTransform(t: Xfrm): PptxTransform {
	return {
		x: emuToPt(t.x),
		y: emuToPt(t.y),
		width: emuToPt(t.w),
		height: emuToPt(t.h),
		rotation: t.rot,
		flipH: t.flipH,
		flipV: t.flipV,
	};
}

/* ------------------------------------------------------------------ */
/*  Text                                                               */
/* ------------------------------------------------------------------ */

/** Paragraph and run properties gathered from one level of the style chain. */
type LevelProps = {
	size?: number;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strike?: boolean;
	allCaps?: boolean;
	color?: PptxColor;
	highlight?: PptxColor;
	font?: string;
	align?: PptxParagraph["align"];
	lineSpacing?: number;
	lineSpacingPoints?: number;
	spaceBefore?: number;
	spaceAfter?: number;
	indent?: number;
	firstIndent?: number;
	bullet?: { char: string } | { autoNum: string; startAt: number } | { none: true };
	/** null: follows the text (`a:buClrTx`, `a:buSzTx`, `a:buFontTx`). */
	bulletColor?: PptxColor | null;
	bulletSize?: { pct: number } | { pts: number } | null;
	bulletFont?: string | null;
};

function readRunProps(rPr: El | undefined, ctx: Ctx): LevelProps {
	if (!rPr) return {};
	const out: LevelProps = {};
	const sz = attrNum(rPr, "sz");
	if (sz != null) out.size = sz / 100;
	const b = attrBool(rPr, "b");
	if (b != null) out.bold = b;
	const i = attrBool(rPr, "i");
	if (i != null) out.italic = i;
	const u = rPr.getAttribute("u");
	if (u) out.underline = u !== "none";
	const strike = rPr.getAttribute("strike");
	if (strike) out.strike = strike !== "noStrike";
	const cap = rPr.getAttribute("cap");
	if (cap) out.allCaps = cap === "all";
	const fill = child(rPr, "a:solidFill");
	const c = fill ? readColor(fill, ctx) : null;
	if (c) out.color = c;
	const hl = child(rPr, "a:highlight");
	const h = hl ? readColor(hl, ctx) : null;
	if (h) out.highlight = h;
	const font = child(rPr, "a:latin")?.getAttribute("typeface");
	if (font) out.font = font;
	return out;
}

const ALIGN: Record<string, PptxParagraph["align"]> = {
	l: "left",
	ctr: "center",
	r: "right",
	just: "justify",
	dist: "justify",
};

function readParaProps(pPr: El | undefined, ctx: Ctx): LevelProps {
	if (!pPr) return {};
	const out: LevelProps = readRunProps(child(pPr, "a:defRPr"), ctx);
	const algn = pPr.getAttribute("algn");
	if (algn && ALIGN[algn]) out.align = ALIGN[algn];
	const marL = attrNum(pPr, "marL");
	if (marL != null) out.indent = emuToPt(marL);
	const first = attrNum(pPr, "indent");
	if (first != null) out.firstIndent = emuToPt(first);
	const lnPct = attrNum(path(pPr, "a:lnSpc", "a:spcPct"), "val");
	if (lnPct != null) out.lineSpacing = lnPct / 100000;
	const lnPts = attrNum(path(pPr, "a:lnSpc", "a:spcPts"), "val");
	if (lnPts != null) out.lineSpacingPoints = lnPts / 100;
	const before = attrNum(path(pPr, "a:spcBef", "a:spcPts"), "val");
	if (before != null) out.spaceBefore = before / 100;
	const after = attrNum(path(pPr, "a:spcAft", "a:spcPts"), "val");
	if (after != null) out.spaceAfter = after / 100;
	if (child(pPr, "a:buNone")) out.bullet = { none: true };
	const buChar = child(pPr, "a:buChar")?.getAttribute("char");
	if (buChar) out.bullet = { char: buChar };
	if (child(pPr, "a:buClrTx")) out.bulletColor = null;
	const buClr = child(pPr, "a:buClr");
	const bc = buClr ? readColor(buClr, ctx) : null;
	if (bc) out.bulletColor = bc;
	if (child(pPr, "a:buSzTx")) out.bulletSize = null;
	const pct = attrNum(child(pPr, "a:buSzPct"), "val");
	if (pct != null) out.bulletSize = { pct: pct / 100000 };
	const pts = attrNum(child(pPr, "a:buSzPts"), "val");
	if (pts != null) out.bulletSize = { pts: pts / 100 };
	if (child(pPr, "a:buFontTx")) out.bulletFont = null;
	const buFont = child(pPr, "a:buFont")?.getAttribute("typeface");
	if (buFont) out.bulletFont = buFont;
	const auto = child(pPr, "a:buAutoNum");
	if (auto) out.bullet = { autoNum: auto.getAttribute("type") ?? "arabicPeriod", startAt: attrNum(auto, "startAt") ?? 1 };
	return out;
}

/** First defined value wins: the list goes from the run itself out to the deck's defaults. */
function merge(chain: LevelProps[]): LevelProps {
	const out: LevelProps = {};
	for (const p of chain) {
		for (const [k, v] of Object.entries(p) as [keyof LevelProps, LevelProps[keyof LevelProps]][]) {
			if (v !== undefined && out[k] === undefined) (out as Record<string, unknown>)[k] = v;
		}
	}
	return out;
}

/** The `lvlNpPr` of a list style (`a:lstStyle`, `p:titleStyle`…) for a 0-based level. */
function levelOf(listStyle: El | undefined, level: number, ctx: Ctx): LevelProps {
	return readParaProps(child(listStyle, `a:lvl${level + 1}pPr`), ctx);
}

function roman(n: number): string {
	const map: [number, string][] = [
		[1000, "m"],
		[900, "cm"],
		[500, "d"],
		[400, "cd"],
		[100, "c"],
		[90, "xc"],
		[50, "l"],
		[40, "xl"],
		[10, "x"],
		[9, "ix"],
		[5, "v"],
		[4, "iv"],
		[1, "i"],
	];
	let s = "";
	for (const [v, r] of map) {
		while (n >= v) {
			s += r;
			n -= v;
		}
	}
	return s;
}

function alpha(n: number): string {
	let s = "";
	let x = n;
	while (x > 0) {
		x--;
		s = String.fromCharCode(97 + (x % 26)) + s;
		x = Math.floor(x / 26);
	}
	return s;
}

/** "arabicPeriod" 3 → "3.", "alphaLcParenR" 2 → "b)", "romanUcPeriod" 4 → "IV.". */
export function autoNumber(type: string, n: number): string {
	let body: string;
	if (type.startsWith("alphaLc")) body = alpha(n);
	else if (type.startsWith("alphaUc")) body = alpha(n).toUpperCase();
	else if (type.startsWith("romanLc")) body = roman(n);
	else if (type.startsWith("romanUc")) body = roman(n).toUpperCase();
	else body = String(n);
	if (type.endsWith("ParenBoth")) return `(${body})`;
	if (type.endsWith("ParenR")) return `${body})`;
	if (type.endsWith("Plain")) return body;
	return `${body}.`;
}

/** Where a text body's styles come from, outermost last. */
type TextStyles = {
	/** List styles from the shape, its layout placeholder, its master placeholder. */
	lists: (El | undefined)[];
	/** The master's titleStyle / bodyStyle / otherStyle for this shape, and the deck default. */
	deck: (El | undefined)[];
	/** Text colour from the shape's style (`fontRef`). */
	fontRefColor: PptxColor | null;
	/** Font from the shape's style (`fontRef idx="major"` → the heading font). */
	fontRefFont: string | null;
};

const INSET_X = 91440;
const INSET_Y = 45720;

function readTextBody(txBody: El | undefined, styles: TextStyles, bodyPrChain: (El | undefined)[], scope: SceneScope): PptxTextBody | null {
	if (!txBody) return null;
	const ctx = scope.ctx;
	const bodyAttr = (name: string): string | null => {
		for (const b of bodyPrChain) {
			const v = b?.getAttribute(name);
			if (v != null) return v;
		}
		return null;
	};
	const bodyPr = child(txBody, "a:bodyPr");
	const autofit = child(bodyPr, "a:normAutofit");
	const fontScale = (attrNum(autofit, "fontScale") ?? 100000) / 100000;
	const lnReduction = (attrNum(autofit, "lnSpcReduction") ?? 0) / 100000;
	const anchorAttr = bodyAttr("anchor");
	const anchor: PptxTextBody["anchor"] = anchorAttr === "ctr" ? "middle" : anchorAttr === "b" ? "bottom" : "top";
	const ins = (name: string, def: number) => emuToPt(Number(bodyAttr(name) ?? def));
	const vert = bodyAttr("vert");

	const counters = new Map<number, number>();
	const paragraphs: PptxParagraph[] = [];
	for (const p of children(txBody, "a:p")) {
		const pPr = child(p, "a:pPr");
		const level = Math.max(0, Math.min(8, attrNum(pPr, "lvl") ?? 0));
		const paraChain = [
			readParaProps(pPr, ctx),
			...styles.lists.map((l) => levelOf(l, level, ctx)),
			...styles.deck.map((l) => levelOf(l, level, ctx)),
		];
		const para = merge(paraChain);
		const runs: PptxRun[] = [];
		const runOf = (text: string, rPr: El | undefined) => {
			const props = merge([readRunProps(rPr, ctx), para]);
			const color = props.color ?? styles.fontRefColor ?? { color: ctx.theme.colors[ctx.clrMap.tx1 ?? "dk1"] ?? "#000000", alpha: 1 };
			const font = resolveFont(props.font ?? styles.fontRefFont ?? "+mn-lt", ctx.theme);
			scope.fonts.add(font);
			runs.push({
				text,
				font,
				size: round2((props.size ?? 18) * fontScale),
				bold: props.bold ?? false,
				italic: props.italic ?? false,
				underline: props.underline ?? false,
				strike: props.strike ?? false,
				allCaps: props.allCaps ?? false,
				color: color.color,
				alpha: color.alpha,
				...(props.highlight && props.highlight.alpha > 0 ? { highlight: props.highlight.color } : {}),
			});
		};
		for (const r of children(p)) {
			if (r.nodeName === "a:fld" && r.getAttribute("type") === "slidenum") {
				// The deck keeps a stand-in ("‹#›", or the number when it was saved); the slide's own number is right.
				runOf(String(scope.slideNumber), child(r, "a:rPr"));
			} else if (r.nodeName === "a:r" || r.nodeName === "a:fld") runOf(child(r, "a:t")?.textContent ?? "", child(r, "a:rPr"));
			else if (r.nodeName === "a:br") runOf("\n", child(r, "a:rPr"));
		}
		const hasText = runs.some((r) => r.text.trim());
		let bullet: string | null = null;
		const b = para.bullet;
		if (hasText && b && !("none" in b)) {
			if ("char" in b) bullet = bulletGlyph(b.char, para.bulletFont ?? null);
			else {
				const n = (counters.get(level) ?? b.startAt - 1) + 1;
				counters.set(level, n);
				bullet = autoNumber(b.autoNum, n);
			}
		}
		// A deeper level restarts once a shallower one follows it.
		for (const k of [...counters.keys()]) if (k > level) counters.delete(k);
		const endProps = merge([readRunProps(child(p, "a:endParaRPr"), ctx), para]);
		paragraphs.push({
			runs,
			level,
			align: para.align ?? "left",
			bullet,
			lineSpacing: para.lineSpacing != null ? round2(para.lineSpacing * (1 - lnReduction)) : null,
			lineSpacingPoints: para.lineSpacingPoints ?? null,
			spaceBefore: para.spaceBefore ?? 0,
			spaceAfter: para.spaceAfter ?? 0,
			indent: para.indent ?? 0,
			...(para.firstIndent ? { firstIndent: para.firstIndent } : {}),
			...(bullet && para.bulletColor ? { bulletColor: para.bulletColor.color } : {}),
			...(bullet && para.bulletSize
				? {
						bulletSize: round2(
							"pts" in para.bulletSize
								? para.bulletSize.pts * fontScale
								: para.bulletSize.pct * (runs.find((r) => r.text.trim())?.size ?? 18),
						),
					}
				: {}),
			...(bullet && b && "char" in b && HEAVY_DASH.test(b.char) ? { bulletBold: true } : {}),
			emptySize: round2((endProps.size ?? 18) * fontScale),
		});
	}
	if (!paragraphs.some((p) => p.runs.some((r) => r.text.trim()))) return null;
	return {
		paragraphs,
		anchor,
		insets: {
			left: ins("lIns", INSET_X),
			top: ins("tIns", INSET_Y),
			right: ins("rIns", INSET_X),
			bottom: ins("bIns", INSET_Y),
		},
		wrap: bodyAttr("wrap") !== "none",
		vertical: vert && vert !== "horz" ? vert : null,
		...(() => {
			const warp = child(bodyPr, "a:prstTxWarp")?.getAttribute("prst");
			return warp && warp !== "textNoShape" ? { warp } : {};
		})(),
	};
}

function resolveFont(font: string, theme: Theme): string {
	if (font.startsWith("+mj")) return theme.majorFont;
	if (font.startsWith("+mn")) return theme.minorFont;
	return font;
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------------------ */
/*  Placeholders                                                       */
/* ------------------------------------------------------------------ */

type Ph = { type: string; idx: string | null };

function placeholderOf(nv: El | undefined): Ph | null {
	const ph = path(nv, "p:nvPr", "p:ph");
	if (!ph) return null;
	return { type: ph.getAttribute("type") ?? "obj", idx: ph.getAttribute("idx") };
}

function normPh(type: string): string {
	if (type === "ctrTitle") return "title";
	if (type === "subTitle" || type === "obj") return "body";
	return type;
}

/** The shapes of a layout or master that are placeholders, by idx and by type. */
type PhIndex = { byIdx: Map<string, El>; byType: Map<string, El> };

function indexPlaceholders(part: Part | null): PhIndex {
	const byIdx = new Map<string, El>();
	const byType = new Map<string, El>();
	const tree = part ? path(part.doc, firstRootName(part.doc), "p:cSld", "p:spTree") : undefined;
	const walk = (el: El | undefined) => {
		for (const c of children(el)) {
			if (c.nodeName === "p:grpSp") {
				walk(c);
				continue;
			}
			const nv = child(c, "p:nvSpPr") ?? child(c, "p:nvPicPr") ?? child(c, "p:nvGraphicFramePr");
			const ph = placeholderOf(nv);
			if (!ph) continue;
			if (ph.idx != null && !byIdx.has(ph.idx)) byIdx.set(ph.idx, c);
			if (!byType.has(ph.type)) byType.set(ph.type, c);
			const norm = normPh(ph.type);
			if (!byType.has(norm)) byType.set(norm, c);
		}
	};
	walk(tree);
	return { byIdx, byType };
}

function firstRootName(doc: XmlDocument): string {
	return children(doc)[0]?.nodeName ?? "";
}

function findPh(index: PhIndex, ph: Ph, byTypeOnly = false): El | undefined {
	if (!byTypeOnly && ph.idx != null) {
		const hit = index.byIdx.get(ph.idx);
		if (hit) return hit;
	}
	return index.byType.get(ph.type) ?? index.byType.get(normPh(ph.type));
}

/* ------------------------------------------------------------------ */
/*  Reading a shape tree                                               */
/* ------------------------------------------------------------------ */

type SceneScope = {
	ctx: Ctx;
	part: Part;
	origin: PptxItem["origin"];
	slideNumber: number;
	layoutPh: PhIndex;
	masterPh: PhIndex;
	master: Part | null;
	deckDefault: El | undefined;
	fonts: Set<string>;
	media: Set<string>;
	notes: PptxNote[];
	/** Chart and SmartArt parts the slides link to, read before the shapes (readTree is not async). */
	frameParts: Map<string, Part>;
	/** The deck's table styles (`ppt/tableStyles.xml`) by style id. */
	tableStyles: Map<string, El>;
};

const BROWSER_PICTURE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

const URI_TABLE = "http://schemas.openxmlformats.org/drawingml/2006/table";
const URI_CHART = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const URI_DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram";

function readTree(tree: El | undefined, scope: SceneScope, groups: { map: GroupMap; fill: PptxFill | null; name: string }[], out: PptxItem[]) {
	for (const el of children(tree)) {
		let node = el;
		// mc:AlternateContent: the PowerPoint 2010+ choice when we read it, else the fallback.
		if (node.nodeName === "mc:AlternateContent") {
			const choice = child(node, "mc:Choice");
			const fallback = child(node, "mc:Fallback");
			const pick = children(choice)[0] ?? children(fallback)[0];
			if (!pick) continue;
			node = pick;
		}
		readNode(node, scope, groups, out);
	}
}

function readNode(node: El, scope: SceneScope, groups: { map: GroupMap; fill: PptxFill | null; name: string }[], out: PptxItem[]) {
	const place = (t: Xfrm): PptxTransform => {
		let x = t;
		for (let i = groups.length - 1; i >= 0; i--) x = applyGroup(x, groups[i]!.map);
		return toTransform(x);
	};
	const groupNames = groups.map((g) => g.name);
	const groupFill = groups.length ? groups[groups.length - 1]!.fill : null;
	const fillScope: FillScope = { ctx: scope.ctx, part: scope.part, groupFill, media: scope.media };

	switch (node.nodeName) {
		case "p:grpSp": {
			const nv = path(node, "p:nvGrpSpPr", "p:cNvPr");
			const grpSpPr = child(node, "p:grpSpPr");
			const map = readGroupMap(grpSpPr);
			const fill = readFill(fillElementOf(grpSpPr), fillScope) ?? groupFill;
			const name = nv?.getAttribute("name") ?? "Group";
			if (map) readTree(node, scope, [...groups, { map, fill, name }], out);
			else readTree(node, scope, groups, out);
			return;
		}
		case "p:sp":
		case "p:cxnSp": {
			const connector = node.nodeName === "p:cxnSp";
			const nvSp = child(node, connector ? "p:nvCxnSpPr" : "p:nvSpPr");
			const cNvPr = child(nvSp, "p:cNvPr");
			if (attrBool(cNvPr, "hidden")) return;
			const ph = placeholderOf(nvSp);
			// A layout or master placeholder is a prompt for the slide, never drawn itself.
			if (ph && scope.origin !== "slide") return;
			const layoutSp = ph ? findPh(scope.layoutPh, ph) : undefined;
			const masterSp = ph ? findPh(scope.masterPh, layoutSp ? (placeholderOf(child(layoutSp, "p:nvSpPr")) ?? ph) : ph, true) : undefined;
			const spPr = child(node, "p:spPr");
			const chainSpPr = [spPr, child(layoutSp, "p:spPr"), child(masterSp, "p:spPr")];
			let xfrm: Xfrm | null = null;
			for (const s of chainSpPr) {
				xfrm = readXfrm(child(s, "a:xfrm"));
				if (xfrm) break;
			}
			if (!xfrm) return;
			const style = child(node, "p:style");
			const geoSpPr = chainSpPr.find((s) => child(s, "a:prstGeom") || child(s, "a:custGeom"));
			let geometry: PptxGeometry | null = geoSpPr ? readGeometry(geoSpPr) : { type: "preset", name: "rect", adjust: {} };
			const name = cNvPr?.getAttribute("name") ?? (connector ? "Connector" : "Shape");
			if (!geometry) {
				scope.notes.push({ slide: scope.slideNumber, item: name, code: "shape_unread" });
				geometry = { type: "preset", name: "rect", adjust: {} };
			}
			// Fill: own, else layout / master placeholder, else the style's fillRef.
			let fill: PptxFill | null = null;
			for (const s of chainSpPr) {
				fill = readFill(fillElementOf(s), fillScope);
				if (fill) break;
			}
			if (!fill) {
				const fillRef = child(style, "a:fillRef");
				const idx = attrNum(fillRef, "idx") ?? 0;
				const c = idx > 0 ? readColor(fillRef, scope.ctx) : null;
				fill = c ? { type: "solid", color: c.color, alpha: c.alpha } : { type: "none" };
			}
			const line = readLine(chainSpPr.find((s) => child(s, "a:ln")) ?? spPr, style, scope.ctx);
			const fontRef = child(style, "a:fontRef");
			const phType = ph ? normPh(ph.type) : null;
			const master = scope.master ? path(scope.master.doc, "p:sldMaster", "p:txStyles") : undefined;
			const deckList = ph
				? [phType === "title" ? child(master, "p:titleStyle") : phType === "body" ? child(master, "p:bodyStyle") : child(master, "p:otherStyle"), scope.deckDefault]
				: [scope.deckDefault];
			const text = readTextBody(
				child(node, "p:txBody"),
				{
					lists: [path(node, "p:txBody", "a:lstStyle"), path(layoutSp, "p:txBody", "a:lstStyle"), path(masterSp, "p:txBody", "a:lstStyle")],
					deck: deckList,
					fontRefColor: readColor(fontRef, scope.ctx),
					fontRefFont: fontRef?.getAttribute("idx") === "major" ? "+mj-lt" : fontRef?.getAttribute("idx") === "minor" ? "+mn-lt" : null,
				},
				[path(node, "p:txBody", "a:bodyPr"), path(layoutSp, "p:txBody", "a:bodyPr"), path(masterSp, "p:txBody", "a:bodyPr")],
				scope,
			);
			// Nothing to draw (an empty placeholder, a shape with no fill, outline or text).
			if (fill.type === "none" && !line && !text) return;
			out.push({
				kind: "shape",
				name,
				id: cNvPr?.getAttribute("id") ?? "",
				transform: place(xfrm),
				origin: scope.origin,
				placeholder: ph?.type ?? null,
				groups: groupNames,
				geometry,
				fill,
				line,
				text,
				connector,
			});
			return;
		}
		case "p:pic": {
			const nv = child(node, "p:nvPicPr");
			const cNvPr = child(nv, "p:cNvPr");
			if (attrBool(cNvPr, "hidden")) return;
			const ph = placeholderOf(nv);
			if (ph && scope.origin !== "slide") return;
			const spPr = child(node, "p:spPr");
			let xfrm = readXfrm(child(spPr, "a:xfrm"));
			if (!xfrm && ph) {
				const lay = findPh(scope.layoutPh, ph);
				const mas = findPh(scope.masterPh, ph, true);
				xfrm = readXfrm(path(lay, "p:spPr", "a:xfrm")) ?? readXfrm(path(mas, "p:spPr", "a:xfrm"));
			}
			if (!xfrm) return;
			const name = cNvPr?.getAttribute("name") ?? "Picture";
			const base = {
				name,
				id: cNvPr?.getAttribute("id") ?? "",
				transform: place(xfrm),
				origin: scope.origin,
				placeholder: ph?.type ?? null,
				groups: groupNames,
			};
			const blipFill = child(node, "p:blipFill");
			const picture = blipFill ? blipMedia(blipFill, scope.part) : null;
			const nvPr = child(nv, "p:nvPr");
			const video = child(nvPr, "a:videoFile");
			const audio = child(nvPr, "a:audioFile");
			if (video || audio) {
				const linkId = (video ?? audio)?.getAttribute("r:link");
				const embedId = first(nvPr, "p14:media")?.getAttribute("r:embed");
				const embed = embedId ? scope.part.rels.get(embedId) : undefined;
				const link = linkId ? scope.part.rels.get(linkId) : undefined;
				const media = embed && !embed.external ? embed.target : link && !link.external ? link.target : null;
				const url = !media && link?.external ? link.target : null;
				if (media) scope.media.add(media);
				if (picture) scope.media.add(picture);
				if (!media) scope.notes.push({ slide: scope.slideNumber, item: name, code: "linked_media" });
				out.push({ ...base, kind: "media", mediaKind: video ? "video" : "audio", media, url, poster: picture });
				return;
			}
			if (!picture) return;
			scope.media.add(picture);
			const src = child(blipFill, "a:srcRect");
			const frac = (n: string) => Math.max(0, (attrNum(src, n) ?? 0) / 100000);
			const alphaMod = attrNum(path(blipFill, "a:blip", "a:alphaModFix"), "amt");
			const browserCanShow = BROWSER_PICTURE.test(picture);
			if (!browserCanShow) scope.notes.push({ slide: scope.slideNumber, item: name, code: "picture_format" });
			out.push({
				...base,
				kind: "picture",
				media: picture,
				crop: { left: frac("l"), top: frac("t"), right: frac("r"), bottom: frac("b") },
				alpha: alphaMod != null ? alphaMod / 100000 : 1,
				line: readLine(spPr, child(node, "p:style"), scope.ctx),
				geometry: readGeometry(spPr) ?? { type: "preset", name: "rect", adjust: {} },
				browserCanShow,
			});
			return;
		}
		case "p:graphicFrame": {
			const nv = child(node, "p:nvGraphicFramePr");
			const cNvPr = child(nv, "p:cNvPr");
			if (attrBool(cNvPr, "hidden")) return;
			const xfrm = readXfrm(child(node, "p:xfrm"));
			if (!xfrm) return;
			const name = cNvPr?.getAttribute("name") ?? "Object";
			const base = {
				name,
				id: cNvPr?.getAttribute("id") ?? "",
				transform: place(xfrm),
				origin: scope.origin,
				placeholder: placeholderOf(nv)?.type ?? null,
				groups: groupNames,
			};
			const data = path(node, "a:graphic", "a:graphicData");
			const uri = data?.getAttribute("uri") ?? "";
			if (uri === URI_TABLE) {
				out.push({ ...base, kind: "table", ...readTable(child(data, "a:tbl"), scope, fillScope, name) });
				return;
			}
			// SmartArt: the deck keeps the diagram drawn as plain shapes
			// (ppt/diagrams/drawingN.xml), placed in the frame's own space. They
			// come in as a group named after the diagram.
			if (uri === URI_DIAGRAM) {
				const drawing = diagramDrawingOf(data, scope);
				const tree = drawing ? path(drawing.doc, "p:drawing", "p:spTree") : undefined;
				if (drawing && tree) {
					const map: GroupMap = { off: xfrm, chX: 0, chY: 0, chW: xfrm.w || 1, chH: xfrm.h || 1 };
					const before = out.length;
					readTree(tree, { ...scope, part: drawing }, [...groups, { map, fill: null, name }], out);
					let n = 0;
					for (let i = before; i < out.length; i++) {
						n++;
						const item = out[i]!;
						if (!item.name.trim() || item.name === "Shape") item.name = `Shape ${n}`;
					}
					if (out.length > before) return;
				}
			}
			// A chart: its data, drawn by the import as a vector picture.
			let chart: PptxChart | null = null;
			if (uri === URI_CHART) {
				const rel = scope.part.rels.get(child(data, "c:chart")?.getAttribute("r:id") ?? "");
				const part = rel && !rel.external ? scope.frameParts.get(rel.target) : undefined;
				if (part) {
					try {
						chart = readPptxChart(part.doc, chartColors(scope.ctx, fillScope));
					} catch {
						chart = null;
					}
				}
			}
			// An embedded object (OLE) carries its own picture.
			const olePic = first(data, "p:pic");
			const fallback = olePic ? blipMediaOfPic(olePic, scope.part) : null;
			if (fallback) scope.media.add(fallback);
			const frameKind: PptxFrameItem["frameKind"] = uri === URI_CHART ? "chart" : uri === URI_DIAGRAM ? "diagram" : "other";
			const code: PptxNoteCode =
				frameKind === "chart"
					? fallback
						? "chart_picture"
						: "chart_left_out"
					: frameKind === "diagram"
						? fallback
							? "diagram_picture"
							: "diagram_left_out"
						: "object_left_out";
			if (!chart && !(frameKind === "other" && fallback)) scope.notes.push({ slide: scope.slideNumber, item: name, code });
			out.push({ ...base, kind: "frame", frameKind, fallback, chart });
			return;
		}
	}
}

/** The drawn copy of a SmartArt diagram: named by its data part, else the only drawing the slide links. */
function diagramDrawingOf(data: El | undefined, scope: SceneScope): Part | undefined {
	const dataRel = scope.part.rels.get(child(data, "dgm:relIds")?.getAttribute("r:dm") ?? "");
	const dataPart = dataRel ? scope.frameParts.get(dataRel.target) : undefined;
	const ext = dataPart ? (dataPart.doc.getElementsByTagName("dsp:dataModelExt")[0] as El | undefined) : undefined;
	const drawingRel = scope.part.rels.get(ext?.getAttribute("relId") ?? "");
	if (drawingRel) return scope.frameParts.get(drawingRel.target);
	const drawings = [...scope.part.rels.values()].filter((r) => r.type === "diagramDrawing");
	return drawings.length === 1 ? scope.frameParts.get(drawings[0]!.target) : undefined;
}

/** A chart's colours through the slide's theme. */
function chartColors(ctx: Ctx, fillScope: FillScope) {
	const accents = ["accent1", "accent2", "accent3", "accent4", "accent5", "accent6"].map((a) => ctx.theme.colors[a] ?? "#4472c4");
	return {
		fillOf(spPr: XmlElement | undefined): string | null {
			const props = spPr as El | undefined;
			const fill = readFill(fillElementOf(props), fillScope);
			if (fill?.type === "solid") return fill.color;
			if (fill?.type === "gradient") return fill.stops[0]?.color ?? null;
			const line = readFill(fillElementOf(child(props, "a:ln")), fillScope);
			return line?.type === "solid" ? line.color : null;
		},
		accent: (i: number) => accents[((i % 6) + 6) % 6]!,
		textColor: ctx.theme.colors[ctx.clrMap.tx1 ?? "dk1"] ?? "#404040",
		font: ctx.theme.minorFont,
	};
}

/**
 * The chart and SmartArt parts a slide, layout or master links to. A SmartArt
 * drawing names its shapes `dsp:` (the 2008 diagram namespace) with the same
 * layout as a slide's `p:` shapes, so it is read under the `p:` names.
 */
async function readFrameParts(zip: Zip, part: Part | null, into: Map<string, Part>): Promise<void> {
	if (!part) return;
	for (const rel of part.rels.values()) {
		if (rel.external || into.has(rel.target)) continue;
		if (rel.type === "chart" || rel.type === "diagramData") {
			const read = await readPart(zip, rel.target);
			if (read) into.set(rel.target, read);
		} else if (rel.type === "diagramDrawing") {
			const xml = await zip.file(rel.target)?.async("string");
			if (!xml) continue;
			const renamed = xml.replace(/<(\/?)dsp:/g, "<$1p:").replace(/xmlns:dsp=/g, "xmlns:p=");
			into.set(rel.target, { path: rel.target, doc: await parseXml(renamed), rels: await readRels(zip, rel.target) });
		}
	}
}

function blipMediaOfPic(pic: El, part: Part): string | null {
	const blipFill = child(pic, "p:blipFill");
	return blipFill ? blipMedia(blipFill, part) : null;
}

/** A table cell's border (`a:lnL` and the like): a line of its own colour, none when unfilled. */
function cellBorder(ln: El | undefined, ctx: Ctx): PptxLine | null {
	if (!ln || child(ln, "a:noFill")) return null;
	const fill = child(ln, "a:solidFill");
	const color = fill ? readColor(fill, ctx) : null;
	if (!color) return null;
	const w = attrNum(ln, "w");
	const width = w != null ? emuToPt(w) : 1;
	if (width <= 0) return null;
	return { color: color.color, alpha: color.alpha, width, dash: child(ln, "a:prstDash")?.getAttribute("val") ?? null, headEnd: "none", tailEnd: "none" };
}

type Side = "left" | "right" | "top" | "bottom";
/** A border a cell or a style sets: a line, `null` for "none", `undefined` for "not set here". */
type SetLine = PptxLine | null | undefined;

/** A table style's line (`a:ln` or `a:lnRef`) inside a `tcBdr` side element. */
function styleLine(side: El | undefined, ctx: Ctx): SetLine {
	if (!side) return undefined;
	const ln = child(side, "a:ln");
	if (ln) return cellBorder(ln, ctx);
	const ref = child(side, "a:lnRef");
	if (ref) {
		const color = readColor(ref, ctx);
		const idx = attrNum(ref, "idx") ?? 0;
		return color && idx > 0 ? { color: color.color, alpha: color.alpha, width: ctx.theme.lineWidths[idx - 1] ?? 0.75, dash: null, headEnd: "none", tailEnd: "none" } : null;
	}
	return undefined;
}

/** A table style's cell fill (`a:fill` or `a:fillRef`). */
function styleFill(tcStyle: El | undefined, fillScope: FillScope): PptxFill | undefined {
	const fill = child(tcStyle, "a:fill");
	if (fill) return readFill(fillElementOf(fill), fillScope) ?? { type: "none" };
	const ref = child(tcStyle, "a:fillRef");
	if (ref) {
		const c = readColor(ref, fillScope.ctx);
		return c && (attrNum(ref, "idx") ?? 0) > 0 ? { type: "solid", color: c.color, alpha: c.alpha } : { type: "none" };
	}
	return undefined;
}

/**
 * What a table style gives one cell: fill, borders, text colour and font, from
 * its parts in PowerPoint's order (whole table, column bands, row bands, last
 * and first column, last and first row; a later part wins). Borders of a part
 * apply to its region: its outer sides at the region's edges, insideH / insideV
 * between its cells.
 */
function styleForCell(
	style: El | undefined,
	flags: Record<"firstRow" | "lastRow" | "firstCol" | "lastCol" | "bandRow" | "bandCol", boolean>,
	size: { rows: number; cols: number },
	cell: { r0: number; r1: number; c0: number; c1: number },
	fillScope: FillScope,
): { fill?: PptxFill; borders: Partial<Record<Side, SetLine>>; color?: PptxColor; font?: string } {
	const out: { fill?: PptxFill; borders: Partial<Record<Side, SetLine>>; color?: PptxColor; font?: string } = { borders: {} };
	if (!style) return out;
	const lastR = size.rows - 1;
	const lastC = size.cols - 1;
	const firstR = flags.firstRow ? 1 : 0;
	const firstC = flags.firstCol ? 1 : 0;
	const parts: { tag: string; rows: [number, number]; cols: [number, number]; on: boolean }[] = [{ tag: "a:wholeTbl", rows: [0, lastR], cols: [0, lastC], on: true }];
	if (flags.bandCol && cell.c0 >= firstC && !(flags.lastCol && cell.c0 === lastC)) {
		parts.push({ tag: (cell.c0 - firstC) % 2 === 0 ? "a:band1V" : "a:band2V", rows: [0, lastR], cols: [cell.c0, cell.c0], on: true });
	}
	if (flags.bandRow && cell.r0 >= firstR && !(flags.lastRow && cell.r0 === lastR)) {
		parts.push({ tag: (cell.r0 - firstR) % 2 === 0 ? "a:band1H" : "a:band2H", rows: [cell.r0, cell.r0], cols: [0, lastC], on: true });
	}
	parts.push({ tag: "a:lastCol", rows: [0, lastR], cols: [lastC, lastC], on: flags.lastCol && cell.c1 === lastC });
	parts.push({ tag: "a:firstCol", rows: [0, lastR], cols: [0, 0], on: flags.firstCol && cell.c0 === 0 });
	parts.push({ tag: "a:lastRow", rows: [lastR, lastR], cols: [0, lastC], on: flags.lastRow && cell.r1 === lastR });
	parts.push({ tag: "a:firstRow", rows: [0, 0], cols: [0, lastC], on: flags.firstRow && cell.r0 === 0 });
	for (const part of parts) {
		if (!part.on) continue;
		const el = child(style, part.tag);
		if (!el) continue;
		const tcStyle = child(el, "a:tcStyle");
		const fill = styleFill(tcStyle, fillScope);
		if (fill) out.fill = fill;
		const bdr = child(tcStyle, "a:tcBdr");
		if (bdr) {
			const set = (side: Side, tag: string) => {
				const v = styleLine(child(bdr, tag), fillScope.ctx);
				if (v !== undefined) out.borders[side] = v;
			};
			set("left", cell.c0 <= part.cols[0] ? "a:left" : "a:insideV");
			set("right", cell.c1 >= part.cols[1] ? "a:right" : "a:insideV");
			set("top", cell.r0 <= part.rows[0] ? "a:top" : "a:insideH");
			set("bottom", cell.r1 >= part.rows[1] ? "a:bottom" : "a:insideH");
		}
		const tx = child(el, "a:tcTxStyle");
		if (tx) {
			const color = readColor(tx, fillScope.ctx) ?? readColor(child(tx, "a:fontRef"), fillScope.ctx);
			if (color) out.color = color;
			const latin = path(tx, "a:font", "a:latin")?.getAttribute("typeface");
			const ref = child(tx, "a:fontRef")?.getAttribute("idx");
			if (latin) out.font = latin;
			else if (ref === "major" || ref === "minor") out.font = ref === "major" ? "+mj-lt" : "+mn-lt";
		}
	}
	return out;
}

function readTable(tbl: El | undefined, scope: SceneScope, fillScope: FillScope, name: string): Omit<PptxTableItem, keyof ItemBase | "kind"> {
	const columns = children(path(tbl, "a:tblGrid"), "a:gridCol").map((c) => emuToPt(attrNum(c, "w") ?? 0));
	const tblPr = path(tbl, "a:tblPr");
	const styleId = path(tblPr, "a:tableStyleId")?.textContent?.trim() ?? "";
	const style = styleId ? scope.tableStyles.get(styleId) : undefined;
	const styled = Boolean(styleId);
	const flags = {
		firstRow: attrBool(tblPr, "firstRow") === true,
		lastRow: attrBool(tblPr, "lastRow") === true,
		firstCol: attrBool(tblPr, "firstCol") === true,
		lastCol: attrBool(tblPr, "lastCol") === true,
		bandRow: attrBool(tblPr, "bandRow") === true,
		bandCol: attrBool(tblPr, "bandCol") === true,
	};
	const trs = children(tbl, "a:tr");
	const size = { rows: trs.length, cols: columns.length };
	const rows = trs.map((tr, ri) => {
		let ci = 0;
		return {
			height: emuToPt(attrNum(tr, "h") ?? 0),
			cells: children(tr, "a:tc").map((tc): PptxTableCell => {
				const tcPr = child(tc, "a:tcPr");
				const colSpan = attrNum(tc, "gridSpan") ?? 1;
				const rowSpan = attrNum(tc, "rowSpan") ?? 1;
				const at = { r0: ri, r1: ri + rowSpan - 1, c0: ci, c1: ci + colSpan - 1 };
				ci += 1;
				const fromStyle = styleForCell(style, flags, size, at, fillScope);
				// The cell's own fill and lines win over the style's.
				const ownFill = fillElementOf(tcPr) ? readFill(fillElementOf(tcPr), fillScope) : null;
				const fill = ownFill ?? fromStyle.fill ?? { type: "none" as const };
				const merged = attrBool(tc, "hMerge") === true || attrBool(tc, "vMerge") === true;
				const border = (tag: string, side: Side): PptxLine | null => {
					const own = child(tcPr, tag);
					if (own) return cellBorder(own, fillScope.ctx);
					return fromStyle.borders[side] ?? null;
				};
				const borders = { left: border("a:lnL", "left"), right: border("a:lnR", "right"), top: border("a:lnT", "top"), bottom: border("a:lnB", "bottom") };
				const text = readTextBody(
					child(tc, "a:txBody"),
					{ lists: [], deck: [scope.deckDefault], fontRefColor: fromStyle.color ?? null, fontRefFont: fromStyle.font ?? null },
					[path(tc, "a:txBody", "a:bodyPr")],
					scope,
				);
				// A cell keeps its anchor and margins on a:tcPr, not on the text body (default: top, 0.1"/0.05").
				if (text) {
					const a = tcPr?.getAttribute("anchor");
					text.anchor = a === "ctr" ? "middle" : a === "b" ? "bottom" : "top";
					const mar = (n: string, d: number) => {
						const v = attrNum(tcPr, n);
						return v != null ? emuToPt(v) : d;
					};
					text.insets = { left: mar("marL", 7.2), top: mar("marT", 3.6), right: mar("marR", 7.2), bottom: mar("marB", 3.6) };
				}
				return {
					...(borders.left || borders.right || borders.top || borders.bottom ? { borders } : {}),
					text,
					fill,
					colSpan,
					rowSpan,
					merged,
				};
			}),
		};
	});
	// A style the deck names but does not define (an old file, a damaged one) leaves its cells plain.
	if (styled && !style) scope.notes.push({ slide: scope.slideNumber, item: name, code: "table_style" });
	return { columns, rows, styled };
}

/* ------------------------------------------------------------------ */
/*  Backgrounds, notes, transitions                                    */
/* ------------------------------------------------------------------ */

function readBackground(part: Part | null, rootName: string, scope: { ctx: Ctx; media: Set<string> }): PptxFill | null {
	if (!part) return null;
	const bg = path(part.doc, rootName, "p:cSld", "p:bg");
	if (!bg) return null;
	const fillScope: FillScope = { ctx: scope.ctx, part, groupFill: null, media: scope.media };
	const bgPr = child(bg, "p:bgPr");
	if (bgPr) return readFill(fillElementOf(bgPr), fillScope);
	const bgRef = child(bg, "p:bgRef");
	if (bgRef) {
		const c = readColor(bgRef, scope.ctx);
		return c ? { type: "solid", color: c.color, alpha: c.alpha } : null;
	}
	return null;
}

async function readNotes(zip: Zip, slide: Part): Promise<string> {
	const rel = relOfType(slide, "notesSlide");
	if (!rel) return "";
	const notes = await readPart(zip, rel.target);
	if (!notes) return "";
	for (const sp of Array.from(notes.doc.getElementsByTagName("p:sp"))) {
		const ph = placeholderOf(child(sp, "p:nvSpPr"));
		if (ph?.type !== "body") continue;
		return children(child(sp, "p:txBody"), "a:p")
			.map((p) => {
				let s = "";
				for (const r of children(p)) {
					if (r.nodeName === "a:r" || r.nodeName === "a:fld") s += child(r, "a:t")?.textContent ?? "";
					else if (r.nodeName === "a:br") s += "\n";
				}
				return s;
			})
			.join("\n")
			.trim();
	}
	return "";
}

const SPEED_MS: Record<string, number> = { fast: 500, med: 750, slow: 1000 };

function readTransition(doc: XmlDocument): { transition: PptxTransition | null; advanceAfterMs: number | null } {
	const tr = first(doc, "p:transition");
	if (!tr) return { transition: null, advanceAfterMs: null };
	const advTm = attrNum(tr, "advTm");
	const effect = children(tr).find((c) => c.nodeName !== "p:sndAc" && c.nodeName !== "p:extLst");
	const dur = attrNum(tr, "p14:dur") ?? SPEED_MS[tr.getAttribute("spd") ?? "fast"] ?? 500;
	return {
		transition: effect ? { type: localName(effect), durationMs: dur } : null,
		advanceAfterMs: advTm,
	};
}

/* ------------------------------------------------------------------ */
/*  The deck                                                           */
/* ------------------------------------------------------------------ */

function slidePathsByName(files: Record<string, unknown>): string[] {
	return Object.keys(files)
		.filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
		.sort((a, b) => Number(/slide(\d+)/i.exec(a)?.[1] ?? 0) - Number(/slide(\d+)/i.exec(b)?.[1] ?? 0));
}

function clrMapOf(master: Part | null, slide: Part): Record<string, string> {
	const map: Record<string, string> = { ...DEFAULT_CLR_MAP };
	const masterMap = master ? path(master.doc, "p:sldMaster", "p:clrMap") : undefined;
	const read = (el: El | undefined) => {
		for (const k of Object.keys(DEFAULT_CLR_MAP)) {
			const v = el?.getAttribute(k);
			if (v) map[k] = v;
		}
	};
	read(masterMap);
	read(path(slide.doc, "p:sld", "p:clrMapOvr", "a:overrideClrMapping"));
	return map;
}

export type ParsePptxScenesOptions = {
	/** Called before each slide is read. */
	onSlide?: (index: number, total: number) => void;
};

/**
 * The weight class of a font file: an Embedded OpenType file's header
 * (PowerPoint's and Google Slides' .fntdata, often compressed past the header),
 * or a plain TrueType/OpenType file's OS/2 table. Null when it is neither.
 */
export function fontFileWeight(b: Uint8Array): number | null {
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	if (b.length >= 36 && v.getUint16(34, true) === 0x504c) {
		const w = v.getUint32(28, true);
		return w >= 1 && w <= 1000 ? w : null;
	}
	if (b.length < 12) return null;
	const tag = v.getUint32(0);
	if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null;
	const n = v.getUint16(4);
	for (let i = 0; i < n && 12 + 16 * i + 16 <= b.length; i++) {
		const at = 12 + 16 * i;
		if (String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!) !== "OS/2") continue;
		const off = v.getUint32(at + 8);
		if (off + 6 > b.length) return null;
		const w = v.getUint16(off + 4);
		return w >= 1 && w <= 1000 ? w : null;
	}
	return null;
}

async function embeddedBoldWeights(zip: Zip, pres: Part): Promise<Record<string, number>> {
	const out: Record<string, number> = {};
	for (const ef of children(first(pres.doc, "p:embeddedFontLst"), "p:embeddedFont")) {
		const family = first(ef, "p:font")?.getAttribute("typeface")?.trim();
		const bold = first(ef, "p:bold");
		const rel = bold ? pres.rels.get(bold.getAttribute("r:id") ?? "") : undefined;
		if (!family || !rel || rel.external) continue;
		const bytes = await zip.file(rel.target)?.async("uint8array");
		const w = bytes ? fontFileWeight(bytes) : null;
		if (w && w !== 700 && w > 400) out[family.toLowerCase()] = w;
	}
	return out;
}

/** Reads a .pptx into scenes: every item of every slide, back to front. */
export async function parsePptxScenes(bytes: Bytes, options: ParsePptxScenesOptions = {}): Promise<PptxScenes> {
	const { default: JSZip } = await import("jszip");
	const zip = (await JSZip.loadAsync(bytes)) as unknown as Zip;

	const pres = await readPart(zip, "ppt/presentation.xml");
	let width = DEFAULT_SLIDE_W_PT;
	let height = DEFAULT_SLIDE_H_PT;
	const sldSz = pres ? first(pres.doc, "p:sldSz") : undefined;
	if (sldSz) {
		width = emuToPt(attrNum(sldSz, "cx") ?? 0) || width;
		height = emuToPt(attrNum(sldSz, "cy") ?? 0) || height;
	}
	const deckDefault = pres ? first(pres.doc, "p:defaultTextStyle") : undefined;

	// Slide order: the presentation's list, else file names.
	let slidePaths: string[] = [];
	if (pres) {
		for (const id of children(first(pres.doc, "p:sldIdLst"), "p:sldId")) {
			const rel = pres.rels.get(id.getAttribute("r:id") ?? "");
			if (rel && !rel.external && zip.file(rel.target)) slidePaths.push(rel.target);
		}
	}
	if (slidePaths.length === 0) slidePaths = slidePathsByName(zip.files);
	if (slidePaths.length === 0) throw new Error("Invalid PPTX: no slides found");

	const fonts = new Set<string>();
	const media = new Set<string>();
	const notes: PptxNote[] = [];
	const cache = new Map<string, Promise<Part | null>>();
	const cached = (p: string) => {
		let hit = cache.get(p);
		if (!hit) {
			hit = readPart(zip, p);
			cache.set(p, hit);
		}
		return hit;
	};
	const themeCache = new Map<string, Theme>();
	const frameParts = new Map<string, Part>();
	// PowerPoint writes every table style the deck uses into tableStyles.xml.
	const tableStyles = new Map<string, El>();
	for (const st of children(path((await readPart(zip, "ppt/tableStyles.xml"))?.doc, "a:tblStyleLst"), "a:tblStyle")) {
		const id = st.getAttribute("styleId");
		if (id) tableStyles.set(id, st);
	}

	const slides: PptxSlide[] = [];
	for (let i = 0; i < slidePaths.length; i++) {
		options.onSlide?.(i, slidePaths.length);
		const slide = await readPart(zip, slidePaths[i]!);
		if (!slide) continue;
		const number = slides.length + 1;
		const layoutRel = relOfType(slide, "slideLayout");
		const layout = layoutRel ? await cached(layoutRel.target) : null;
		const masterRel = layout ? relOfType(layout, "slideMaster") : undefined;
		const master = masterRel ? await cached(masterRel.target) : null;
		const themeRel = master ? relOfType(master, "theme") : undefined;
		let theme = DEFAULT_THEME;
		if (themeRel) {
			theme = themeCache.get(themeRel.target) ?? parseTheme((await cached(themeRel.target))?.doc);
			themeCache.set(themeRel.target, theme);
		}
		const ctx: Ctx = { theme, clrMap: clrMapOf(master, slide) };
		const layoutPh = indexPlaceholders(layout);
		const masterPh = indexPlaceholders(master);
		await readFrameParts(zip, master, frameParts);
		await readFrameParts(zip, layout, frameParts);
		await readFrameParts(zip, slide, frameParts);
		const shared = { ctx, slideNumber: number, layoutPh, masterPh, master, deckDefault, fonts, media, notes, frameParts, tableStyles };

		const sld = path(slide.doc, "p:sld");
		const items: PptxItem[] = [];
		// The master's and layout's own drawings sit behind the slide's, unless switched off.
		const layoutShowsMaster = attrBool(path(layout?.doc, "p:sldLayout"), "showMasterSp") !== false;
		const slideShowsMaster = attrBool(sld, "showMasterSp") !== false;
		if (slideShowsMaster && layoutShowsMaster && master) {
			readTree(path(master.doc, "p:sldMaster", "p:cSld", "p:spTree"), { ...shared, part: master, origin: "master" }, [], items);
		}
		if (slideShowsMaster && layout) {
			readTree(path(layout.doc, "p:sldLayout", "p:cSld", "p:spTree"), { ...shared, part: layout, origin: "layout" }, [], items);
		}
		readTree(path(sld, "p:cSld", "p:spTree"), { ...shared, part: slide, origin: "slide" }, [], items);

		const background =
			readBackground(slide, "p:sld", shared) ??
			readBackground(layout, "p:sldLayout", shared) ??
			readBackground(master, "p:sldMaster", shared) ?? { type: "solid", color: theme.colors[ctx.clrMap.bg1 ?? "lt1"] ?? "#ffffff", alpha: 1 };

		const { transition, advanceAfterMs } = readTransition(slide.doc);
		const hasAnimations = (path(sld, "p:timing")?.getElementsByTagName("p:par").length ?? 0) > 0;
		if (hasAnimations) notes.push({ slide: number, item: null, code: "animations" });

		slides.push({
			number,
			hidden: sld?.getAttribute("show") === "0",
			background,
			items,
			notes: await readNotes(zip, slide),
			transition,
			advanceAfterMs,
			hasAnimations,
		});
	}

	const boldWeights = pres ? await embeddedBoldWeights(zip, pres) : {};

	return {
		width,
		height,
		slides,
		fonts: [...fonts].sort(),
		...(Object.keys(boldWeights).length ? { boldWeights } : {}),
		notes,
		mediaPaths: [...media].sort(),
		async readMedia(p: string) {
			return (await zip.file(p)?.async("uint8array")) ?? null;
		},
	};
}

/** All the text of a text body, paragraphs on their own lines (bullets left out). */
export function textOfBody(body: PptxTextBody | null): string {
	if (!body) return "";
	return body.paragraphs
		.map((p) => p.runs.map((r) => r.text).join(""))
		.join("\n")
		.trim();
}

/**
 * Symbol-font bullets as the characters they show. Wingdings and Symbol put
 * pictures on letter codes ("§" is a small square in Wingdings), and the web
 * fonts we draw with have none of them.
 */
const SYMBOL_BULLETS: Record<string, Record<string, string>> = {
	wingdings: { "§": "▪", n: "■", l: "●", o: "□", q: "❑", v: "❖", "Ø": "➢", "ü": "✓", "û": "✗", "Ü": "➢", "à": "➔", "è": "➔", "Ÿ": "•", w: "◆", u: "◆" },
	symbol: { "·": "•", "-": "–", "Þ": "⇒", "®": "→" },
};

/**
 * A bullet character as it can be drawn: a symbol font's letter as its
 * picture, and a box-drawing bar (Google Slides' "╸" dash) as a hyphen, which
 * the text's own font has; the browser's stand-in for a box-drawing piece is
 * a heavy block that fills its cell.
 */
/** Heavy horizontal box-drawing characters: a bullet drawn with one comes in as a bold hyphen. */
const HEAVY_DASH = /^[\u2501\u2505\u2509\u254d\u2578\u257a\u257c\u257e]$/;

export function bulletGlyph(char: string, font: string | null): string {
	const family = font?.trim().toLowerCase().replace(/ \d+$/, "") ?? "";
	const table = SYMBOL_BULLETS[family];
	if (table) return table[char] ?? "•";
	if (/^[\u2500-\u257f]$/.test(char)) return /[\u2500-\u2501\u2504\u2505\u2508\u2509\u254c\u254d\u2574-\u257f]/.test(char) ? "-" : "•";
	return char;
}

