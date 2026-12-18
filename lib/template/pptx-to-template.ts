/**
 * A PowerPoint deck, read as scenes (lib/doc-parse/pptx-scene.ts), as a video
 * template: one scene per slide, every item its own editable clip.
 *
 * The result is the ShotStack-shaped edit JSON templates are saved as, so it
 * opens through lib/template/converter.ts like any other template:
 *   - text → `rich-text` clips placed by pixel `left` / `top` / `right`
 *   - rectangles and circles with a plain fill → `shape` clips
 *   - every other shape, outline, gradient and connector → `svg` clips
 *   - pictures, chart / object pictures → `image` clips in their box (`openreelZone`)
 *   - embedded video and sound → `video` / `audio` clips
 *   - tables → a shape and a text clip per cell
 *   - backgrounds → a full-frame clip at the back of each scene
 *   - tracks by role and clip kind (layout, pictures, shapes, tables, charts,
 *     text, titles, footer), shared wherever clips do not overlap; overlapping
 *     clips keep the slide's order (EditBuilder.place)
 *
 * Files never pass through here as URLs we choose: `assetUrl` is the caller's
 * (signed in: the person's storage; a guest: This computer), and it gets the
 * crop to apply, since the editor does not keep a picture's crop.
 */

import { EXT_SCHEMA_VERSION, OPENREEL_EXT_MERGE_KEY, serializeExtensions } from "@/lib/editor/extensions";
import { chartToSvg } from "@/lib/template/pptx-chart-svg";
import type {
	PptxFill,
	PptxGeometry,
	PptxItem,
	PptxLine,
	PptxNote,
	PptxParagraph,
	PptxRun,
	PptxScenes,
	PptxSlide,
	PptxTextBody,
	PptxTransform,
} from "@/lib/doc-parse/pptx-scene";

/* ------------------------------------------------------------------ */
/*  Options and result                                                 */
/* ------------------------------------------------------------------ */

export type PptxAssetRequest = {
	/** Zip path in the deck ("ppt/media/image3.png"). */
	path: string;
	bytes: Uint8Array;
	kind: "picture" | "video" | "audio";
	/** Fractions to cut from each side before storing (pictures only), or null. */
	crop: { left: number; top: number; right: number; bottom: number } | null;
	/**
	 * The frame's outline when it is not a rectangle (a circle, a curved corner),
	 * to cut the picture to after the crop: an SVG path in a `width` × `height`
	 * box standing for the picture, drawn scaled by `scaleX`, `scaleY` (a custom
	 * outline keeps its own units). The editor has no picture masks, so the
	 * stored file carries the shape, transparent outside it.
	 */
	shape?: PictureOutline | null;
	/** The deck's name for the item, for the stored file's name. */
	name: string;
};

export type PictureOutline = { d: string; width: number; height: number; scaleX: number; scaleY: number };

/** Stores one file and answers its address, or null when it cannot. */
export type PptxAssetUrl = (request: PptxAssetRequest) => Promise<string | null>;

export type PptxToEditOptions = {
	/** Video size in pixels; default from the slide shape (defaultVideoSize). */
	width?: number;
	height?: number;
	/** Seconds per slide when the slide sets no auto-advance (P4: 5). */
	slideSeconds?: number;
	/** 1-based, inclusive. */
	slides?: { from: number; to: number };
	/** Hidden slides are skipped unless asked for (P6). */
	includeHidden?: boolean;
	assetUrl: PptxAssetUrl;
	onSlide?: (index: number, total: number) => void;
	/**
	 * Speaks a slide's speaker notes (stage 4, `narrateNotes`): the stored
	 * speech's address and length, or null to leave the slide silent. The scene
	 * grows to the speech plus a short pause when the speech is longer.
	 */
	narrate?: (slide: { number: number; notes: string }) => Promise<{ src: string; seconds: number } | null>;
	/**
	 * Measures text with the font the editor will draw it in (a canvas in the
	 * browser): where a line breaks decides where a bottom- or middle-anchored
	 * box puts its text. Null, or no measurer, falls back to an average glyph.
	 */
	measureText?: PptxTextMeasure;
};

/** Width in points of `text` set in `font` at `sizePt`, or null when that font cannot be measured here. */
export type PptxTextMeasure = (text: string, font: { family: string; weight: number; italic: boolean }, sizePt: number) => number | null;

/** Width in points of text[start, end) of one paragraph's text. */
type SpanWidth = (start: number, end: number) => number;

/** Silence after a slide's narration before the next slide comes in. */
export const NARRATION_TAIL_SECONDS = 0.6;

export type PptxImportItemKind = "text" | "shape" | "svg" | "picture" | "video" | "audio" | "background";

export type PptxImportScene = {
	/** The slide's number in the deck. */
	slide: number;
	start: number;
	length: number;
	notes: string;
	items: { clipId: string; kind: PptxImportItemKind; name: string }[];
	/** Seconds of narration from the notes, when they were spoken. */
	narrationSeconds?: number;
};

export type PptxImportNoteCode =
	| PptxNote["code"]
	| "shape_approximated"
	| "picture_frame_shape"
	| "media_missing";

export type PptxImportNote = { slide: number; item: string | null; code: PptxImportNoteCode };

export type PptxImportResult = {
	/** ShotStack-shaped edit JSON, ready to save as a template. */
	edit: Record<string, unknown>;
	scenes: PptxImportScene[];
	notes: PptxImportNote[];
	/** Fonts shown as another family (P3). */
	fontsReplaced: { from: string; to: string }[];
	hiddenSkipped: number;
};

/* ------------------------------------------------------------------ */
/*  Sizes and fonts                                                    */
/* ------------------------------------------------------------------ */

/** The video size for a deck: 1080 high, as wide as the slide shape (16:9 → 1920, 4:3 → 1440). */
export function defaultVideoSize(deck: { width: number; height: number }): { width: number; height: number } {
	const ratio = deck.width > 0 && deck.height > 0 ? deck.width / deck.height : 16 / 9;
	if (ratio >= 1) return { width: even(1080 * ratio), height: 1080 };
	return { width: 1080, height: even(1080 / ratio) };
}

function even(n: number): number {
	return Math.max(2, Math.round(n / 2) * 2);
}

/**
 * Office fonts that cannot be shipped, and the free family that stands in
 * (P3). Lowercased keys; a family not listed is used as named (most decks'
 * other fonts are Google families, loaded on demand).
 */
const FONT_STAND_INS: ReadonlyMap<string, string> = new Map([
	["calibri", "Carlito"],
	["calibri light", "Carlito"],
	["cambria", "Caladea"],
	["aptos", "Inter"],
	["aptos display", "Inter"],
	["aptos narrow", "Inter"],
	["segoe ui", "Open Sans"],
	["segoe ui light", "Open Sans"],
	["segoe ui semibold", "Open Sans"],
	["century gothic", "Didact Gothic"],
	["gill sans mt", "Lato"],
	["gill sans", "Lato"],
	["franklin gothic book", "Libre Franklin"],
	["franklin gothic medium", "Libre Franklin"],
	["franklin gothic demi", "Libre Franklin"],
	["garamond", "EB Garamond"],
	["book antiqua", "EB Garamond"],
	["palatino linotype", "EB Garamond"],
	["trebuchet ms", "Fira Sans"],
	["tahoma", "Open Sans"],
	["consolas", "Inconsolata"],
	["courier new", "Courier Prime"],
	["arial narrow", "Archivo Narrow"],
	["arial black", "Archivo Black"],
	["impact", "Anton"],
	["comic sans ms", "Comic Neue"],
	["candara", "Lato"],
	["corbel", "Lato"],
	["constantia", "Lora"],
	["rockwell", "Roboto Slab"],
	["baskerville", "Libre Baskerville"],
	["avenir", "Nunito Sans"],
	["avenir next", "Nunito Sans"],
	["futura", "Jost"],
	["helvetica neue", "Inter"],
	["segoe print", "Patrick Hand"],
]);

/** The family to draw a deck font with (P3). */
export function standInFont(family: string): string {
	return FONT_STAND_INS.get(family.trim().toLowerCase()) ?? family.trim();
}

const WEIGHT_WORDS: [RegExp, number][] = [
	[/^(thin|hairline)$/, 100],
	[/^(extra|ultra)[ -]?light$/, 200],
	[/^light$/, 300],
	[/^(regular|book|normal)$/, 400],
	[/^medium$/, 500],
	[/^(semi|demi)[ -]?bold$/, 600],
	[/^bold$/, 700],
	[/^(extra|ultra)[ -]?bold$/, 800],
	[/^(black|heavy)$/, 900],
];

/**
 * A deck font as the family, weight and slope to draw it with. Google Slides
 * names each weight as a family of its own ("Red Hat Display Black",
 * "Montserrat SemiBold Italic"); Google Fonts has one family with weights, so
 * the weight and slope come off the name. A stand-in (P3) wins.
 */
export function fontFace(family: string): { family: string; weight: number | null; italic: boolean } {
	const clean = family.trim();
	const stand = FONT_STAND_INS.get(clean.toLowerCase());
	if (stand) return { family: stand, weight: null, italic: false };
	let rest = clean;
	let italic = false;
	if (/ italic$/i.test(rest)) {
		italic = true;
		rest = rest.replace(/ italic$/i, "");
	}
	let weight: number | null = null;
	// Two words first ("Extra Bold"), then one.
	for (const words of [2, 1]) {
		const parts = rest.split(" ");
		if (parts.length <= words) continue;
		const tail = parts.slice(-words).join(" ").toLowerCase();
		const hit = WEIGHT_WORDS.find(([re]) => re.test(tail));
		if (hit) {
			weight = hit[1];
			rest = parts.slice(0, -words).join(" ");
			break;
		}
	}
	if (weight == null && !italic) return { family: clean, weight: null, italic: false };
	return { family: rest, weight, italic };
}

/* ------------------------------------------------------------------ */
/*  Placement: slide points → video pixels (letterboxed, P4)          */
/* ------------------------------------------------------------------ */

type Frame = {
	/** Pixels per point. */
	scale: number;
	offsetX: number;
	offsetY: number;
	width: number;
	height: number;
};

function frameFor(deck: { width: number; height: number }, width: number, height: number): Frame {
	const scale = Math.min(width / deck.width, height / deck.height);
	return {
		scale,
		offsetX: (width - deck.width * scale) / 2,
		offsetY: (height - deck.height * scale) / 2,
		width,
		height,
	};
}

type Box = { x: number; y: number; w: number; h: number };

function boxPx(t: PptxTransform, f: Frame): Box {
	return { x: f.offsetX + t.x * f.scale, y: f.offsetY + t.y * f.scale, w: t.width * f.scale, h: t.height * f.scale };
}

function r1(n: number): number {
	return Math.round(n * 10) / 10;
}

/**
 * A path gradient's stops for an SVG radial gradient, which goes through its
 * stops evenly with the distance: PowerPoint's colour at distance d (0 at the
 * focus, 1 at the rim) is its stops' colour at d², so the stops are resampled
 * at 17 distances. Colours that are not #rrggbb are left as they are.
 */
export function squaredStops(stops: readonly { position: number; color: string; alpha: number }[]): { position: number; color: string; alpha: number }[] {
	const rgb = (c: string) => (/^#[0-9a-f]{6}$/i.test(c) ? [1, 3, 5].map((i) => Number.parseInt(c.slice(i, i + 2), 16)) : null);
	const parsed = stops.map((s) => ({ ...s, rgb: rgb(s.color) }));
	if (parsed.length < 2 || parsed.some((s) => !s.rgb)) return stops.map((s) => ({ ...s, position: Math.sqrt(s.position) }));
	const at = (t: number) => {
		const i = parsed.findIndex((s) => s.position >= t);
		if (i <= 0) return i === 0 ? parsed[0]! : parsed[parsed.length - 1]!;
		const a = parsed[i - 1]!;
		const b = parsed[i]!;
		const k = b.position > a.position ? (t - a.position) / (b.position - a.position) : 0;
		const c = a.rgb!.map((v, j) => Math.round(v + (b.rgb![j]! - v) * k));
		return { color: `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`, alpha: a.alpha + (b.alpha - a.alpha) * k };
	};
	const out: { position: number; color: string; alpha: number }[] = [];
	for (let n = 0; n <= 16; n++) {
		const d = n / 16;
		const { color, alpha } = at(d * d);
		out.push({ position: d, color, alpha });
	}
	return out;
}

function r4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

/** Six significant figures: a custom path in EMUs scales by about 0.0001, which r4 rounds 27 % off. */
function sig(n: number): number {
	return Number(n.toPrecision(6));
}

/** A box as the editor's fitted zone: fractions of the frame. */
function zoneOf(b: Box, f: Frame) {
	return { x: r4(b.x / f.width), y: r4(b.y / f.height), w: r4(b.w / f.width), h: r4(b.h / f.height) };
}

/** Centre placement for shape and SVG clips: offset from the frame's centre, y up. */
function centred(b: Box, f: Frame) {
	return {
		position: "center",
		offset: { x: r4((b.x + b.w / 2) / f.width - 0.5), y: r4(0.5 - (b.y + b.h / 2) / f.height) },
		width: Math.max(1, Math.round(b.w)),
		height: Math.max(1, Math.round(b.h)),
	};
}

function rotation(t: PptxTransform): Record<string, unknown> {
	const angle = Math.round(t.rotation * 100) / 100;
	return angle ? { transform: { rotate: { angle } } } : {};
}

/* ------------------------------------------------------------------ */
/*  SVG for shapes                                                     */
/* ------------------------------------------------------------------ */

function svgDataUrl(svg: string): string {
	return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** Fill as SVG attributes, with a gradient definition when it needs one. */
function svgPaint(fill: PptxFill, w: number, h: number, id: string): { attr: string; defs: string } {
	if (fill.type === "solid") {
		return { attr: `fill="${fill.color}"${fill.alpha < 1 ? ` fill-opacity="${r4(fill.alpha)}"` : ""}`, defs: "" };
	}
	if (fill.type === "gradient" && fill.radial?.path === "rect") {
		// A rect path gradient: rings are rectangles, from the focus (first stop)
		// to the box's edges (last). Above, below, left and right of the focus the
		// colour follows one axis only, so it is four triangles meeting at the
		// focus, each with a straight gradient. Both sides of a seam are the same
		// colour, so they are drawn without antialiasing and no line shows.
		const fx = fill.radial.focus.x * w;
		const fy = fill.radial.focus.y * h;
		const stops = fill.stops
			.map((s) => `<stop offset="${r4(s.position)}" stop-color="${s.color}"${s.alpha < 1 ? ` stop-opacity="${r4(s.alpha)}"` : ""}/>`)
			.join("");
		const sides: { pts: [number, number][]; to: [number, number] }[] = [
			{ pts: [[0, 0], [w, 0]], to: [fx, 0] },
			{ pts: [[w, 0], [w, h]], to: [w, fy] },
			{ pts: [[w, h], [0, h]], to: [fx, h] },
			{ pts: [[0, h], [0, 0]], to: [0, fy] },
		];
		let grads = "";
		let shapes = "";
		sides.forEach((side, i) => {
			if (Math.hypot(side.to[0] - fx, side.to[1] - fy) < 0.01) return;
			const gid = `${id}s${i}`;
			grads += `<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${r1(fx)}" y1="${r1(fy)}" x2="${r1(side.to[0])}" y2="${r1(side.to[1])}">${stops}</linearGradient>`;
			const pts = [...side.pts, [fx, fy]].map(([x, y]) => `${r1(x)},${r1(y)}`).join(" ");
			shapes += `<polygon points="${pts}" fill="url(#${gid})" shape-rendering="crispEdges"/>`;
		});
		const defs = `${grads}<pattern id="${id}" patternUnits="userSpaceOnUse" x="0" y="0" width="${r1(w)}" height="${r1(h)}">${shapes}</pattern>`;
		return { attr: `fill="url(#${id})"`, defs };
	}
	if (fill.type === "gradient" && fill.radial) {
		// A path gradient: the first stop at the focus, the last where the farthest
		// corner is (PowerPoint's circle reaches the corners). A shape path is drawn
		// as the same circle. PowerPoint goes through the stops by the square of
		// the distance (Rutland slide 39: a quarter of the way at half the
		// distance), so the colours are sampled along that curve.
		const fx = fill.radial.focus.x * w;
		const fy = fill.radial.focus.y * h;
		const r = Math.max(Math.hypot(fx, fy), Math.hypot(w - fx, fy), Math.hypot(fx, h - fy), Math.hypot(w - fx, h - fy));
		const stops = squaredStops(fill.stops)
			.map((s) => `<stop offset="${r4(s.position)}" stop-color="${s.color}"${s.alpha < 1 ? ` stop-opacity="${r4(s.alpha)}"` : ""}/>`)
			.join("");
		const defs = `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${r1(fx)}" cy="${r1(fy)}" r="${r1(Math.max(1, r))}">${stops}</radialGradient>`;
		return { attr: `fill="url(#${id})"`, defs };
	}
	if (fill.type === "gradient") {
		// OOXML angle: 0 = left→right, clockwise. Spread across the box.
		const a = (fill.angle * Math.PI) / 180;
		const dx = Math.cos(a);
		const dy = Math.sin(a);
		const half = (Math.abs(dx) * w + Math.abs(dy) * h) / 2;
		const cx = w / 2;
		const cy = h / 2;
		const stops = fill.stops
			.map((s) => `<stop offset="${r4(s.position)}" stop-color="${s.color}"${s.alpha < 1 ? ` stop-opacity="${r4(s.alpha)}"` : ""}/>`)
			.join("");
		const defs = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${r1(cx - dx * half)}" y1="${r1(cy - dy * half)}" x2="${r1(cx + dx * half)}" y2="${r1(cy + dy * half)}">${stops}</linearGradient>`;
		return { attr: `fill="url(#${id})"`, defs };
	}
	return { attr: 'fill="none"', defs: "" };
}

function svgStroke(line: PptxLine | null, scale: number): string {
	if (!line) return "";
	const width = Math.max(0.5, line.width * scale);
	const dash =
		line.dash && line.dash !== "solid"
			? ` stroke-dasharray="${line.dash.toLowerCase().includes("dot") ? `${r1(width)} ${r1(width * 2)}` : `${r1(width * 4)} ${r1(width * 3)}`}"`
			: "";
	return ` stroke="${line.color}" stroke-width="${r1(width)}"${line.alpha < 1 ? ` stroke-opacity="${r4(line.alpha)}"` : ""}${dash}`;
}

/** Regular polygon or star points inside a w × h box. */
function starPoints(w: number, h: number, points: number, inner: number): string {
	const out: string[] = [];
	const n = points * (inner < 1 ? 2 : 1);
	for (let i = 0; i < n; i++) {
		const r = inner < 1 && i % 2 === 1 ? inner : 1;
		const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
		out.push(`${r1(w / 2 + (w / 2) * r * Math.cos(a))},${r1(h / 2 + (h / 2) * r * Math.sin(a))}`);
	}
	return out.join(" ");
}

const STAR_POINTS: Record<string, number> = { star4: 4, star5: 5, star6: 6, star7: 7, star8: 8, star10: 10, star12: 12, star16: 16, star24: 24, star32: 32 };
const POLYGON_SIDES: Record<string, number> = { pentagon: 5, hexagon: 6, heptagon: 7, octagon: 8, decagon: 10, dodecagon: 12 };

/** A w × h box with each corner (top-left, top-right, bottom-right, bottom-left) rounded, or cut when `snip`. */
function cornerPath(w: number, h: number, [tl, tr, br, bl]: [number, number, number, number], snip: boolean): (paint: string) => string {
	const c = (r: number, x: number, y: number) => (r <= 0 ? "" : snip ? `L${r1(x)} ${r1(y)}` : `A${r1(r)} ${r1(r)} 0 0 1 ${r1(x)} ${r1(y)}`);
	const d = [
		`M${r1(tl)} 0`,
		`L${r1(w - tr)} 0`,
		c(tr, w, tr),
		`L${r1(w)} ${r1(h - br)}`,
		c(br, w - br, h),
		`L${r1(bl)} ${r1(h)}`,
		c(bl, 0, h - bl),
		`L0 ${r1(tl)}`,
		c(tl, tl, 0),
		"Z",
	].join("");
	return (paint) => `<path d="${d}" ${paint}/>`;
}

/** The path of a box with all four corners rounded by r. */
function cornerPoints(w: number, h: number, r: number): string {
	return /d="([^"]+)"/.exec(cornerPath(w, h, [r, r, r, r], false)(""))![1]!;
}

/**
 * Part of the ellipse filling a w × h box, from `startDeg` clockwise to
 * `endDeg` (0° pointing right). A pie closes on the centre, a chord on itself,
 * an arc stays open. The angles are where the edge lies (as PowerPoint means
 * them), not the ellipse's own parameter.
 */
function ellipseArc(w: number, h: number, startDeg: number, endDeg: number, kind: string): string {
	const rx = w / 2;
	const ry = h / 2;
	const at = (deg: number) => {
		const t = (deg * Math.PI) / 180;
		const u = Math.atan2(rx * Math.sin(t), ry * Math.cos(t));
		return [rx + rx * Math.cos(u), ry + ry * Math.sin(u)] as const;
	};
	let sweep = (((endDeg - startDeg) % 360) + 360) % 360;
	if (sweep === 0) sweep = 360;
	const [x1, y1] = at(startDeg);
	if (sweep >= 359.99) {
		// A whole ellipse: two halves, since one arc cannot end where it starts.
		const [xm, ym] = at(startDeg + 180);
		return `M${r1(x1)} ${r1(y1)}A${r1(rx)} ${r1(ry)} 0 1 1 ${r1(xm)} ${r1(ym)}A${r1(rx)} ${r1(ry)} 0 1 1 ${r1(x1)} ${r1(y1)}Z`;
	}
	const [x2, y2] = at(startDeg + sweep);
	const arc = `A${r1(rx)} ${r1(ry)} 0 ${sweep > 180 ? 1 : 0} 1 ${r1(x2)} ${r1(y2)}`;
	if (kind === "pie") return `M${r1(rx)} ${r1(ry)}L${r1(x1)} ${r1(y1)}${arc}Z`;
	return `M${r1(x1)} ${r1(y1)}${arc}${kind === "chord" ? "Z" : ""}`;
}

/**
 * The outline of a preset or custom shape as an SVG element, in a w × h box.
 * `approximated` is set when the preset is not one we draw and a rectangle
 * stands in.
 */
function shapeElement(geometry: PptxGeometry, w: number, h: number): { el: (paint: string) => string; approximated: boolean } {
	if (geometry.type === "path") {
		const sx = w / geometry.width;
		const sy = h / geometry.height;
		return {
			el: (paint) => {
				const at = `transform="scale(${sig(sx)} ${sig(sy)})" vector-effect="non-scaling-stroke"`;
				const unfilled = `${paint.replace(/\s*fill(-opacity)?="[^"]*"/g, "")} fill="none"`;
				const unstroked = `${paint.replace(/\s*stroke(-[a-z]+)?="[^"]*"/g, "")} stroke="none"`;
				const parts = [
					geometry.d ? `<path d="${geometry.d}" ${at} ${paint}/>` : "",
					geometry.lineOnly ? `<path d="${geometry.lineOnly}" ${at} ${unfilled}/>` : "",
					geometry.fillOnly ? `<path d="${geometry.fillOnly}" ${at} ${unstroked}/>` : "",
				].filter(Boolean);
				return parts.length === 1 ? parts[0]! : `<g>${parts.join("")}</g>`;
			},
			approximated: false,
		};
	}
	const adj = (name: string, def: number) => (geometry.adjust[name] ?? def) / 100000;
	const m = Math.min(w, h);
	const poly = (pts: [number, number][]) => (paint: string) => `<polygon points="${pts.map(([x, y]) => `${r1(x)},${r1(y)}`).join(" ")}" ${paint}/>`;
	switch (geometry.name) {
		case "rect":
		case "flowChartProcess":
			return { el: (p) => `<rect x="0" y="0" width="${r1(w)}" height="${r1(h)}" ${p}/>`, approximated: false };
		case "frame": {
			// A border with a hole: the outer box less the inner one (adj1 = border, of the short side).
			const b = Math.min(adj("adj1", 12500), 0.5) * m;
			const d = `M0 0H${r1(w)}V${r1(h)}H0Z M${r1(b)} ${r1(b)}V${r1(h - b)}H${r1(w - b)}V${r1(b)}Z`;
			return { el: (p) => `<path d="${d}" fill-rule="evenodd" ${p}/>`, approximated: false };
		}
		case "round1Rect":
		case "round2SameRect":
		case "round2DiagRect":
		case "snip1Rect":
		case "snip2SameRect":
		case "snip2DiagRect": {
			// Corners top-left, top-right, bottom-right, bottom-left, each rounded or cut by its radius.
			const a1 = Math.min(adj("adj1", 16667), 0.5) * m;
			const a2 = Math.min(adj("adj2", geometry.name.endsWith("DiagRect") || geometry.name.endsWith("SameRect") ? 0 : 16667), 0.5) * m;
			const one = Math.min(adj("adj", 16667), 0.5) * m;
			const radii: [number, number, number, number] = geometry.name.endsWith("1Rect")
				? [0, one, 0, 0]
				: geometry.name.endsWith("SameRect")
					? [a1, a1, a2, a2]
					: [a1, a2, a1, a2];
			return { el: cornerPath(w, h, radii, geometry.name.startsWith("snip")), approximated: false };
		}
		case "teardrop": {
			// A circle whose top-right quarter runs out to a point (adj 100000: the box's corner).
			const hc = w / 2;
			const vc = h / 2;
			const a = Math.min(Math.max(adj("adj", 100000), 0), 2);
			const x1 = hc + hc * a;
			const y1 = vc - (vc * a);
			const x2 = (hc + x1) / 2;
			const y2 = (vc + y1) / 2;
			const d = `M0 ${r1(vc)}A${r1(hc)} ${r1(vc)} 0 0 1 ${r1(hc)} 0Q${r1(x2)} 0 ${r1(x1)} ${r1(y1)}Q${r1(w)} ${r1(y2)} ${r1(w)} ${r1(vc)}A${r1(hc)} ${r1(vc)} 0 0 1 ${r1(hc)} ${r1(h)}A${r1(hc)} ${r1(vc)} 0 0 1 0 ${r1(vc)}Z`;
			return { el: (p) => `<path d="${d}" ${p}/>`, approximated: false };
		}
		case "pie":
		case "chord":
		case "arc": {
			// From adj1 to adj2, clockwise, in 60000ths of a degree; a pie closes on the centre.
			const start = geometry.adjust.adj1 ?? 0;
			const end = geometry.adjust.adj2 ?? 16200000;
			const d = ellipseArc(w, h, start / 60000, end / 60000, geometry.name);
			return { el: (p) => `<path d="${d}" ${geometry.name === "arc" ? p.replace(/fill="[^"]*"/, 'fill="none"') : p}/>`, approximated: false };
		}
		case "wedgeRectCallout":
		case "wedgeRoundRectCallout": {
			// A box with a tail to its tip (adj1, adj2: the tip from the centre, of the width and height).
			const tx = w / 2 + (geometry.adjust.adj1 ?? -20833) / 100000 * w;
			const ty = h / 2 + (geometry.adjust.adj2 ?? 62500) / 100000 * h;
			const r = geometry.name === "wedgeRoundRectCallout" ? Math.min(adj("adj3", 16667), 0.5) * m : 0;
			const box = cornerPoints(w, h, r);
			const vertical = Math.abs(ty - h / 2) * w > Math.abs(tx - w / 2) * h;
			const tail: string = vertical
				? (() => {
						const ey = ty > h / 2 ? h : 0;
						const bx = tx < w / 2 ? w * 2 / 12 : w * 7 / 12;
						return `${r1(bx)} ${r1(ey)} ${r1(tx)} ${r1(ty)} ${r1(bx + w * 3 / 12)} ${r1(ey)}`;
					})()
				: (() => {
						const ex = tx > w / 2 ? w : 0;
						const by = ty < h / 2 ? h * 2 / 12 : h * 7 / 12;
						return `${r1(ex)} ${r1(by)} ${r1(tx)} ${r1(ty)} ${r1(ex)} ${r1(by + h * 3 / 12)}`;
					})();
			// Simple and good enough: the box, then the tail drawn over it in the same paint.
			return {
				el: (p) => `<g><path d="${box}" ${p}/><polygon points="${tail}" ${p.replace(/stroke="[^"]*"/, 'stroke="none"')}/></g>`,
				approximated: false,
			};
		}
		case "roundRect":
		case "flowChartAlternateProcess": {
			const r = adj("adj", 16667) * m;
			return { el: (p) => `<rect x="0" y="0" width="${r1(w)}" height="${r1(h)}" rx="${r1(r)}" ${p}/>`, approximated: false };
		}
		case "ellipse":
		case "flowChartConnector":
			return { el: (p) => `<ellipse cx="${r1(w / 2)}" cy="${r1(h / 2)}" rx="${r1(w / 2)}" ry="${r1(h / 2)}" ${p}/>`, approximated: false };
		case "triangle":
		case "flowChartExtract":
			return { el: poly([[adj("adj", 50000) * w, 0], [w, h], [0, h]]), approximated: false };
		case "rtTriangle":
			return { el: poly([[0, 0], [w, h], [0, h]]), approximated: false };
		case "diamond":
		case "flowChartDecision":
			return { el: poly([[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]]), approximated: false };
		case "parallelogram":
		case "flowChartInputOutput": {
			const o = adj("adj", 25000) * m;
			return { el: poly([[o, 0], [w, 0], [w - o, h], [0, h]]), approximated: false };
		}
		case "trapezoid": {
			const o = adj("adj", 25000) * m;
			return { el: poly([[o, 0], [w - o, 0], [w, h], [0, h]]), approximated: false };
		}
		case "homePlate": {
			const o = adj("adj", 50000) * m;
			return { el: poly([[0, 0], [w - o, 0], [w, h / 2], [w - o, h], [0, h]]), approximated: false };
		}
		case "chevron": {
			const o = adj("adj", 50000) * m;
			return { el: poly([[0, 0], [w - o, 0], [w, h / 2], [w - o, h], [0, h], [o, h / 2]]), approximated: false };
		}
		case "rightArrow":
		case "leftArrow": {
			const shaft = adj("adj1", 50000) * h;
			const head = adj("adj2", 50000) * m;
			const pts: [number, number][] = [
				[0, (h - shaft) / 2],
				[w - head, (h - shaft) / 2],
				[w - head, 0],
				[w, h / 2],
				[w - head, h],
				[w - head, (h + shaft) / 2],
				[0, (h + shaft) / 2],
			];
			return { el: poly(geometry.name === "leftArrow" ? pts.map(([x, y]) => [w - x, y]) : pts), approximated: false };
		}
		case "upArrow":
		case "downArrow": {
			const shaft = adj("adj1", 50000) * w;
			const head = adj("adj2", 50000) * m;
			const pts: [number, number][] = [
				[(w - shaft) / 2, h],
				[(w - shaft) / 2, head],
				[0, head],
				[w / 2, 0],
				[w, head],
				[(w + shaft) / 2, head],
				[(w + shaft) / 2, h],
			];
			return { el: poly(geometry.name === "downArrow" ? pts.map(([x, y]) => [x, h - y]) : pts), approximated: false };
		}
		case "plus":
		case "mathPlus": {
			const o = adj("adj", 25000) * m;
			return {
				el: poly([[o, 0], [w - o, 0], [w - o, o], [w, o], [w, h - o], [w - o, h - o], [w - o, h], [o, h], [o, h - o], [0, h - o], [0, o], [o, o]]),
				approximated: false,
			};
		}
	}
	const star = STAR_POINTS[geometry.name];
	if (star) {
		const inner = star === 5 ? adj("adj", 19098) * 2 : adj("adj", 37500) * 2;
		return { el: (p) => `<polygon points="${starPoints(w, h, star, Math.min(0.95, inner))}" ${p}/>`, approximated: false };
	}
	const sides = POLYGON_SIDES[geometry.name];
	if (sides) return { el: (p) => `<polygon points="${starPoints(w, h, sides, 1)}" ${p}/>`, approximated: false };
	return { el: (p) => `<rect x="0" y="0" width="${r1(w)}" height="${r1(h)}" ${p}/>`, approximated: true };
}

const LINE_PRESETS = new Set([
	"line",
	"straightConnector1",
	"bentConnector2",
	"bentConnector3",
	"bentConnector4",
	"curvedConnector2",
	"curvedConnector3",
	"curvedConnector4",
]);

function isLineGeometry(g: PptxGeometry): boolean {
	return g.type === "preset" && LINE_PRESETS.has(g.name);
}

function arrowMarker(id: string, color: string): string {
	return `<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="${color}"/></marker>`;
}

/* ------------------------------------------------------------------ */
/*  Text                                                               */
/* ------------------------------------------------------------------ */

/** The run style that covers the most characters: the paragraph group's look (P2). */
function mainRun(runs: PptxRun[]): PptxRun | undefined {
	const weight = new Map<PptxRun, number>();
	let best: PptxRun | undefined;
	let bestN = -1;
	for (const r of runs) {
		const key = runs.find(
			(o) =>
				o.font === r.font &&
				o.size === r.size &&
				o.bold === r.bold &&
				o.italic === r.italic &&
				o.color === r.color,
		)!;
		const n = (weight.get(key) ?? 0) + r.text.replace(/\s/g, "").length;
		weight.set(key, n);
		if (n > bestN) {
			bestN = n;
			best = key;
		}
	}
	return best;
}

/** PowerPoint's single line spacing is about 1.2 × the font size. */
const SINGLE_LINE = 1.2;
/** Average glyph width as a share of the font size, for line-count estimates. */
const AVG_GLYPH = 0.5;

function paragraphText(p: PptxParagraph): string {
	const text = p.runs.map((r) => (r.allCaps ? r.text.toUpperCase() : r.text)).join("");
	return p.bullet ? `${p.bullet} ${text}` : text;
}

function lineHeightOf(p: PptxParagraph, size: number): number {
	if (p.lineSpacingPoints != null && size > 0) return Math.max(0.6, p.lineSpacingPoints / size);
	return SINGLE_LINE * (p.lineSpacing ?? 1);
}

/**
 * Lines a paragraph wraps to, as the editor breaks them (line-breaks.ts in
 * actioneditor-core): at spaces, a line taking words while the stretch from
 * its first word measures within the box. A word too wide for the box runs
 * past it on its own line, so a one-word title ("Hello!" at 96 pt in a narrow
 * bottom-anchored box) stays one line. `spanWidth` measures text[start, end)
 * in points; by default an average glyph.
 */
export function wrappedLines(text: string, size: number, widthPt: number, spanWidth: SpanWidth = (a, b) => [...text.slice(a, b)].length * size * AVG_GLYPH): number {
	let lines = 1;
	let lineStart = -1;
	let at = 0;
	for (const word of text.split(" ")) {
		const ws = at;
		at += word.length + 1;
		if (!word) continue;
		if (lineStart < 0) lineStart = ws;
		else if (spanWidth(lineStart, ws + word.length) > widthPt) {
			lines++;
			lineStart = ws;
		}
	}
	return lines;
}

/** Estimated height in points of a paragraph set at `widthPt`. */
function paragraphHeight(p: PptxParagraph, widthPt: number, wrap: boolean, measure?: (p: PptxParagraph) => SpanWidth | undefined): number {
	const main = mainRun(p.runs);
	const size = main?.size ?? p.emptySize;
	const text = paragraphText(p);
	const span = wrap && widthPt > 0 ? measure?.(p) : undefined;
	let lines = 0;
	let base = 0;
	for (const part of text.split("\n")) {
		const from = base;
		lines += wrap && widthPt > 0 ? wrappedLines(part, size, widthPt, span ? (a, b) => span(from + a, from + b) : undefined) : 1;
		base += part.length + 1;
	}
	return lines * size * lineHeightOf(p, size) + p.spaceBefore + p.spaceAfter;
}

/** `gapPt`: the space between its paragraphs (the one before's after plus the next one's before), one per group. */
type TextGroup = { paragraphs: PptxParagraph[]; main: PptxRun; topPt: number; heightPt: number; gapPt: number | null };

/** The space between two paragraphs, points: PowerPoint adds the first's after to the next one's before. */
function gapBetween(a: PptxParagraph, b: PptxParagraph): number {
	return a.spaceAfter + b.spaceBefore;
}

const hasSoftBreak = (p: PptxParagraph) => p.runs.some((r) => r.text.includes("\n"));

/**
 * Whether `p` can follow a group's last paragraph with the group's one gap.
 * The editor puts the gap at every "\n", and a line break inside a paragraph
 * (`a:br`) is a "\n" too, so paragraphs with one join only where there is no gap.
 */
function gapFits(g: TextGroup, p: PptxParagraph): boolean {
	const gap = gapBetween(g.paragraphs[g.paragraphs.length - 1]!, p);
	if (g.gapPt != null && Math.abs(g.gapPt - gap) >= 0.01) return false;
	return gap < 0.01 || ![...g.paragraphs, p].some(hasSoftBreak);
}

function addToGroup(g: TextGroup, p: PptxParagraph, h: number) {
	if (g.gapPt == null) g.gapPt = gapBetween(g.paragraphs[g.paragraphs.length - 1]!, p);
	g.paragraphs.push(p);
	g.heightPt += h;
}

/** Consecutive paragraphs with the same look become one text clip (P2). */
function groupParagraphs(body: PptxTextBody, innerWidthPt: number, measure?: (p: PptxParagraph) => SpanWidth | undefined): { groups: TextGroup[]; totalPt: number } {
	const groups: TextGroup[] = [];
	let y = 0;
	let current: TextGroup | null = null;
	for (const p of body.paragraphs) {
		const h = paragraphHeight(p, innerWidthPt - p.indent, body.wrap, measure);
		const hasText = p.runs.some((r) => r.text.trim());
		if (!hasText) {
			// An empty paragraph is an empty line of its group, unless its spacing differs.
			if (current && gapFits(current, p)) addToGroup(current, p, h);
			else current = null;
			y += h;
			continue;
		}
		const main = mainRun(p.runs)!;
		const same =
			current &&
			current.main.font === main.font &&
			current.main.size === main.size &&
			current.main.bold === main.bold &&
			current.main.italic === main.italic &&
			current.main.color === main.color &&
			current.main.alpha === main.alpha &&
			current.paragraphs[0]!.align === p.align &&
			current.paragraphs[0]!.indent === p.indent &&
			!!current.paragraphs[0]!.bullet === !!p.bullet &&
			lineHeightOf(current.paragraphs[0]!, current.main.size) === lineHeightOf(p, main.size) &&
			gapFits(current, p);
		if (current && same) {
			addToGroup(current, p, h);
		} else {
			current = { paragraphs: [p], main, topPt: y, heightPt: h, gapPt: null };
			groups.push(current);
		}
		y += h;
	}
	return { groups, totalPt: y };
}

/**
 * The estimated width, points, of a group's widest word, a little generous
 * (the estimate is an average glyph), to tell where a word may not fit its box.
 */
function longestWordPt(g: TextGroup): number {
	let most = 0;
	for (const p of g.paragraphs) {
		for (const r of p.runs) {
			for (const w of r.text.split(/\s+/)) most = Math.max(most, [...w].length * r.size * AVG_GLYPH * 1.15);
		}
	}
	return most;
}

/* ------------------------------------------------------------------ */
/*  Building                                                           */
/* ------------------------------------------------------------------ */

type Category = "text" | "graphic" | "media" | "audio";

/**
 * What a clip is on its slide, which picks its track: the slide's background,
 * the layout's own drawings (the same on every slide that uses it), the title,
 * the footer (slide number, date, footer text), a table, a chart, or anything else.
 */
type Role = "background" | "layout" | "title" | "footer" | "table" | "chart" | "content";

/**
 * A track: one role and one clip kind. The editor splits a track holding
 * several kinds into one per kind (pictures in front of text in front of
 * shapes), which would undo the slide's order, so a track never mixes kinds.
 */
type Lane = { key: string; rank: number; id: string; name: string; clips: Record<string, unknown>[] };

/** A track's kind of content and where it sits by default, back (0) to front. */
function laneBase(role: Role, category: Exclude<Category, "audio">): { key: string; name: string; rank: number } {
	switch (role) {
		case "background":
			return category === "media" ? { key: "background-picture", name: "Background picture", rank: 1 } : { key: "background", name: "Background", rank: 0 };
		case "layout":
			if (category === "media") return { key: "layout-pictures", name: "Layout pictures", rank: 2 };
			if (category === "graphic") return { key: "layout-shapes", name: "Layout shapes", rank: 3 };
			return { key: "layout-text", name: "Layout text", rank: 4 };
		case "table":
			if (category === "graphic") return { key: "table-cells", name: "Table cells", rank: 7 };
			if (category === "text") return { key: "table-text", name: "Table text", rank: 8 };
			break;
		case "chart":
			if (category === "graphic") return { key: "charts", name: "Charts", rank: 9 };
			break;
		case "title":
			if (category === "text") return { key: "titles", name: "Titles", rank: 11 };
			break;
		case "footer":
			if (category === "text") return { key: "footer", name: "Footer", rank: 12 };
			break;
	}
	if (category === "media") return { key: "pictures", name: "Pictures", rank: 5 };
	if (category === "graphic") return { key: "shapes", name: "Shapes", rank: 6 };
	return { key: "text", name: "Text", rank: 10 };
}

function roleOf(item: PptxItem): Role {
	if (item.origin !== "slide") return "layout";
	const ph = item.placeholder;
	if (ph === "sldNum" || ph === "ftr" || ph === "dt") return "footer";
	if (ph === "title" || ph === "ctrTitle") return "title";
	if (item.kind === "table") return "table";
	if (item.kind === "frame" && item.chart) return "chart";
	return "content";
}

/** A clip made for the slide, waiting for its track. */
type Pending = {
	id: string;
	depth: number;
	category: Category;
	role: Role;
	/** Push order within the slide. */
	order: number;
	/** Where it is drawn, pixels; null overlaps everything. */
	area: Box | null;
	clip: Record<string, unknown>;
	/** The slide's top-level group it came from, if any (mergeGroupVectors). */
	group?: string;
};

const CATEGORY_ORDER: Record<Category, number> = { media: 0, graphic: 1, text: 2, audio: 3 };

function overlaps(a: Box | null, b: Box | null): boolean {
	if (!a || !b) return true;
	const e = 0.5;
	return a.x < b.x + b.w - e && b.x < a.x + a.w - e && a.y < b.y + b.h - e && b.y < a.y + a.h - e;
}

/** A box in pixels, grown to hold its turn and a margin. */
function areaOf(t: PptxTransform, f: Frame, pad = 0): Box {
	const b = boxPx(t, f);
	const rad = (t.rotation * Math.PI) / 180;
	const cos = Math.abs(Math.cos(rad));
	const sin = Math.abs(Math.sin(rad));
	const w = b.w * cos + b.h * sin;
	const h = b.w * sin + b.h * cos;
	const cx = b.x + b.w / 2;
	const cy = b.y + b.h / 2;
	return { x: cx - w / 2 - pad, y: cy - h / 2 - pad, w: w + pad * 2, h: h + pad * 2 };
}

const TRANSITIONS: Record<string, string | null> = {
	cut: null,
	fade: "fade",
	dissolve: "fade",
	push: "slideLeft",
	cover: "slideLeft",
	pull: "slideLeft",
	wipe: "wipeLeft",
	split: "reveal",
	randomBar: "fade",
};

class EditBuilder {
	/** Picture, shape and text tracks, back to front. */
	readonly visual: Lane[] = [];
	readonly sound: Lane[] = [];
	narration: Lane | null = null;
	readonly notes: PptxImportNote[] = [];
	readonly fontsReplaced = new Map<string, string>();
	/** Text clips' words in a style of their own, paragraph spacing and word cutting, by clip id: saved as the editor's own extension. */
	readonly textExt = new Map<string, TextExt>();
	/** The deck's embedded bold faces that are not 700 (PptxScenes.boldWeights). */
	boldWeights: Record<string, number> = {};
	/** PptxToEditOptions.measureText. */
	measureText: PptxTextMeasure | null = null;
	private gradientId = 0;
	private readonly laneCount = new Map<string, number>();

	constructor(
		readonly frame: Frame,
		readonly assetUrl: PptxAssetUrl,
		readonly readMedia: (path: string) => Promise<Uint8Array | null>,
	) {}

	newLane(key: string, rank: number, name: string): Lane {
		const n = (this.laneCount.get(key) ?? 0) + 1;
		this.laneCount.set(key, n);
		return { key, rank, id: `pptx-lane-${key}${n > 1 ? `-${n}` : ""}`, name, clips: [] };
	}

	/**
	 * Tracks for one slide's clips. Each goes on the rearmost track of its kind
	 * that is in front of every clip it overlaps and was drawn before on the
	 * slide (or is that clip's own track, which draws in order); a new track
	 * only when none fits, placed among its kind's default order. Clips that do
	 * not overlap can share a track whatever their order, so the number of
	 * tracks follows the slide's real layers, not its number of items.
	 */
	place(pending: Pending[]) {
		const list = [...pending].sort((a, b) => a.depth - b.depth || CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] || a.order - b.order);
		const placed: { lane: Lane; area: Box | null; svg: boolean }[] = [];
		let sounds = 0;
		for (const p of list) {
			const clip = { id: p.id, ...p.clip };
			if (p.category === "audio") {
				let lane = this.sound[sounds];
				if (!lane) {
					lane = this.newLane("sound", 0, "Sound");
					this.sound.push(lane);
				}
				sounds++;
				lane.clips.push(clip);
				continue;
			}
			const base = laneBase(p.role, p.category);
			// A graphics track draws its plain shapes before its SVGs, whatever their order.
			const plain = (p.clip.asset as { type?: string } | undefined)?.type === "shape";
			const svg = p.category === "graphic" && !plain;
			const lanes = this.visual;
			const behind = placed.filter((q) => overlaps(q.area, p.area)).map((q) => ({ ...q, at: lanes.indexOf(q.lane) }));
			const floor = Math.max(-1, ...behind.map((q) => q.at));
			let chosen: Lane | null = null;
			for (let i = Math.max(0, floor); i < lanes.length && !chosen; i++) {
				const lane = lanes[i]!;
				if (lane.key !== base.key) continue;
				if (behind.every((q) => i > q.at || (q.lane === lane && !(plain && q.svg)))) chosen = lane;
			}
			if (!chosen) {
				chosen = this.newLane(base.key, base.rank, base.name);
				let at = floor + 1;
				while (at < lanes.length && lanes[at]!.rank <= base.rank) at++;
				lanes.splice(at, 0, chosen);
			}
			chosen.clips.push(clip);
			placed.push({ lane: chosen, area: p.area, svg });
		}
	}

	/** Every track, front first, each clip marked with its track for the editor. */
	tracks(): { clips: Record<string, unknown>[] }[] {
		const named = (lanes: Lane[]) => {
			// Several tracks of a kind are numbered back to front.
			const total = new Map<string, number>();
			for (const l of lanes) total.set(l.key, (total.get(l.key) ?? 0) + 1);
			const seen = new Map<string, number>();
			for (const l of lanes) {
				const n = (seen.get(l.key) ?? 0) + 1;
				seen.set(l.key, n);
				const base = l.key === "sound" ? "Sound" : l.name.replace(/ \d+$/, "");
				l.name = (total.get(l.key) ?? 1) > 1 ? `${base} ${n}` : base;
			}
		};
		named(this.visual);
		named(this.sound);
		const all = [...[...this.visual].reverse(), ...this.sound, ...(this.narration ? [this.narration] : [])];
		return all.map((l) => ({ clips: l.clips.map((c) => ({ ...c, openreelTrack: { id: l.id, name: l.name } })) }));
	}

	nextId(): string {
		return `g${this.gradientId++}`;
	}

	font(family: string): string {
		return this.face(family).family;
	}

	face(family: string): ReturnType<typeof fontFace> {
		const face = fontFace(family);
		if (face.family !== family.trim()) this.fontsReplaced.set(family, face.weight ? `${face.family} ${face.weight}` : face.family);
		return face;
	}

	async store(
		path: string,
		kind: PptxAssetRequest["kind"],
		name: string,
		crop: PptxAssetRequest["crop"],
		shape: PictureOutline | null = null,
	): Promise<string | null> {
		const bytes = await this.readMedia(path);
		if (!bytes) return null;
		return this.assetUrl({ path, bytes, kind, crop, name, ...(shape ? { shape } : {}) });
	}
}

type SceneCtx = {
	b: EditBuilder;
	slide: PptxSlide;
	start: number;
	length: number;
	transitionIn: string | null;
	items: PptxImportScene["items"];
	/** Next clip number within the slide. */
	n: { value: number };
	/** The role of the item being added. */
	role: Role;
	/** Its clips, given tracks once the slide is done. */
	pending: Pending[];
	/** The top-level group of the item being added, if it is in one. */
	group?: string;
};

function clipBase(s: SceneCtx, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		start: r4(s.start),
		length: r4(s.length),
		...(s.transitionIn ? { transition: { in: s.transitionIn } } : {}),
		...extra,
	};
}

function push(
	s: SceneCtx,
	depth: number,
	category: Category,
	kind: PptxImportItemKind,
	name: string,
	area: Box | null,
	clip: Record<string, unknown>,
) {
	const id = `pptx-${s.slide.number}-${s.n.value++}`;
	s.pending.push({ id, depth, category, role: depth < 0 ? "background" : s.role, order: s.pending.length, area, clip, ...(s.group && depth >= 0 ? { group: s.group } : {}) });
	s.items.push({ clipId: id, kind, name });
	return id;
}

type RunStyle = { color?: string; fontFamily?: string; fontWeight?: number; fontStyle?: "normal" | "italic"; highlight?: string; fontSize?: number; underline?: true; strike?: true };

/** What a text clip keeps in the editor's extension blob (lib/editor/extensions.ts ClipExtensions). */
type TextExt = {
	styledRuns?: { text: string; runs: (RunStyle & { start: number; end: number })[] };
	paragraphSpacing?: number;
	breakWords?: true;
	hangBullets?: true;
	bulletTab?: number;
};

/** How a run is drawn: its family, weight and slope after the weight words come off its font name. */
function runLook(r: PptxRun, boldWeights: Record<string, number>): { family: string; weight: number; italic: boolean } {
	const face = fontFace(r.font);
	return { family: face.family, weight: r.bold ? boldWeight(r.font, face.weight, boldWeights) : (face.weight ?? 400), italic: r.italic || face.italic };
}

/** Bold: the deck's own bold face when it embeds one heavier than 700, else at least 700. */
/**
 * Widths of stretches of a paragraph's text (paragraphText: bullet, then the
 * runs), each run measured in its own font, weight and size as the editor
 * draws styled runs; a run whose font cannot be measured here is estimated.
 */
function paragraphSpanWidth(b: EditBuilder, p: PptxParagraph): SpanWidth | undefined {
	const main = mainRun(p.runs);
	const measure = b.measureText;
	if (!main || !measure) return undefined;
	const pieces: { start: number; end: number; text: string; look: ReturnType<typeof runLook>; size: number }[] = [];
	let at = 0;
	const add = (text: string, r: PptxRun) => {
		pieces.push({ start: at, end: at + text.length, text, look: runLook(r, b.boldWeights), size: r.size });
		at += text.length;
	};
	if (p.bullet) add(`${p.bullet} `, main);
	for (const r of p.runs) add(r.allCaps ? r.text.toUpperCase() : r.text, r);
	return (start, end) => {
		let w = 0;
		for (const piece of pieces) {
			const a = Math.max(start, piece.start);
			const z = Math.min(end, piece.end);
			if (z <= a) continue;
			const text = piece.text.slice(a - piece.start, z - piece.start);
			w += measure(text, piece.look, piece.size) ?? [...text].length * piece.size * AVG_GLYPH;
		}
		return w;
	};
}

function boldWeight(font: string, faceWeight: number | null, boldWeights: Record<string, number>): number {
	return Math.max(boldWeights[font.trim().toLowerCase()] ?? 700, faceWeight ?? 0);
}

/**
 * The words of a group that differ from its main run in family, colour,
 * weight, slope, size or decoration, as offsets into the clip's text
 * (paragraphText joined by "\n"). `family` turns a deck font into the family
 * drawn (and notes a stand-in).
 */
function groupRuns(g: TextGroup, boldWeights: Record<string, number>, scale: number, family: (font: string) => string): (RunStyle & { start: number; end: number })[] {
	const main = runLook(g.main, boldWeights);
	const out: (RunStyle & { start: number; end: number })[] = [];
	let at = 0;
	g.paragraphs.forEach((p, pi) => {
		if (pi > 0) at += 1;
		if (p.bullet) {
			// The bullet's own colour and size (a:buClr, a:buSz*); never taller than the text, so the line keeps its height.
			const lead = p.runs.find((r) => r.text.trim()) ?? g.main;
			const size = p.bulletSize != null ? Math.min(p.bulletSize, lead.size) : lead.size;
			const color = p.bulletColor ?? lead.color;
			const style: RunStyle = {
				...(color !== g.main.color ? { color } : {}),
				...(size !== g.main.size ? { fontSize: r1(size * scale) } : {}),
				...(p.bulletBold && main.weight < 700 ? { fontWeight: 700 } : {}),
			};
			if (Object.keys(style).length) out.push({ start: at, end: at + p.bullet.length, ...style });
			at += p.bullet.length + 1;
		}
		for (const r of p.runs) {
			const len = r.text.length;
			const look = runLook(r, boldWeights);
			const style: RunStyle = {
				...(r.text.trim() && look.family !== main.family ? { fontFamily: family(r.font) } : {}),
				...(r.color !== g.main.color ? { color: r.color } : {}),
				...(look.weight !== main.weight ? { fontWeight: look.weight } : {}),
				...(look.italic !== main.italic ? { fontStyle: look.italic ? ("italic" as const) : ("normal" as const) } : {}),
				...(r.highlight ? { highlight: r.highlight } : {}),
				...(r.size !== g.main.size ? { fontSize: r1(r.size * scale) } : {}),
				...(r.underline ? { underline: true as const } : {}),
				...(r.strike ? { strike: true as const } : {}),
			};
			if (len && Object.keys(style).length) {
				const prev = out[out.length - 1];
				if (prev && prev.end === at && prev.fontFamily === style.fontFamily && prev.color === style.color && prev.fontWeight === style.fontWeight && prev.fontStyle === style.fontStyle && prev.highlight === style.highlight && prev.fontSize === style.fontSize && prev.underline === style.underline && prev.strike === style.strike) prev.end = at + len;
				else out.push({ start: at, end: at + len, ...style });
			}
			at += len;
		}
	});
	return out;
}

/**
 * Where a rotated box's text anchor goes. PowerPoint turns a box about its
 * centre; the editor turns a text clip about its anchor (the first line's
 * left/top). So the anchor is turned about the box's centre first, and turning
 * the text about it then puts every line where PowerPoint draws it (Rutland
 * slide 17: the labels on the 45° bars sat beside them).
 */
export function turnedAnchor(left: number, top: number, t: Pick<PptxTransform, "x" | "y" | "width" | "height" | "rotation">, f: Pick<Frame, "scale" | "offsetX" | "offsetY">): { left: number; top: number } {
	if (!t.rotation) return { left, top };
	const cx = f.offsetX + (t.x + t.width / 2) * f.scale;
	const cy = f.offsetY + (t.y + t.height / 2) * f.scale;
	const a = (t.rotation * Math.PI) / 180;
	const dx = left - cx;
	const dy = top - cy;
	return { left: cx + dx * Math.cos(a) - dy * Math.sin(a), top: cy + dx * Math.sin(a) + dy * Math.cos(a) };
}

/** Text of a box (or table cell) as clips, one per group of same-looking paragraphs. */
/** Of a capital letter's em, how much is ink: WordArt's "textPlain" stretches the ink to the box. */
const CAP_INK = 0.72;

/**
 * WordArt plain text ("textPlain") is stretched to fill its box, whatever its
 * size says (Rutland slide 30: the S, W, O, T on the circles name no size and
 * came in at the 18 pt default, a third of their height). The editor cannot
 * stretch text, so each line gets the size whose capitals fill its share of
 * the box's height, smaller if the line would then be wider than the box, and
 * is centred in the box without margins, as WordArt draws it.
 */
export function warpedToFill(body: PptxTextBody, t: Pick<PptxTransform, "width" | "height">, widthAt1pt: (p: PptxParagraph) => number): PptxTextBody {
	if (body.warp !== "textPlain") return body;
	const lines = body.paragraphs.filter((p) => p.runs.some((r) => r.text.trim()));
	if (!lines.length) return body;
	const byHeight = t.height / lines.length / CAP_INK;
	const widest = Math.max(...lines.map((p) => widthAt1pt(p)));
	const size = Math.max(1, Math.round(Math.min(byHeight, widest > 0 ? t.width / widest : byHeight) * 10) / 10);
	return {
		...body,
		anchor: "middle",
		wrap: false,
		insets: { left: 0, top: 0, right: 0, bottom: 0 },
		paragraphs: body.paragraphs.map((p) => ({ ...p, spaceBefore: 0, spaceAfter: 0, lineSpacing: null, lineSpacingPoints: null, runs: p.runs.map((r) => ({ ...r, size })) })),
	};
}

function addText(s: SceneCtx, depth: number, name: string, given: PptxTextBody, t: PptxTransform) {
	const body = warpedToFill(given, t, (p) => {
		const one = { ...p, runs: p.runs.map((r) => ({ ...r, size: 1 })) };
		const span = s.b.measureText ? paragraphSpanWidth(s.b, one) : undefined;
		const text = paragraphText(one);
		return span ? span(0, text.length) : [...text].length * AVG_GLYPH;
	});
	const f = s.b.frame;
	const innerW = Math.max(1, t.width - body.insets.left - body.insets.right);
	const innerH = Math.max(0, t.height - body.insets.top - body.insets.bottom);
	const { groups, totalPt } = groupParagraphs(body, innerW, s.b.measureText ? (p) => paragraphSpanWidth(s.b, p) : undefined);
	const anchorPt = body.anchor === "middle" ? (innerH - totalPt) / 2 : body.anchor === "bottom" ? innerH - totalPt : 0;
	for (const g of groups) {
		const first = g.paragraphs[0]!;
		const size = g.main.size;
		// A bullet hangs left of its text by the first-line indent (negative), else about a character.
		const bulletShift = first.bullet ? Math.min(first.indent, first.firstIndent != null && first.firstIndent < 0 ? -first.firstIndent : size * 0.9) : 0;
		const leftPt = t.x + body.insets.left + Math.max(0, first.indent - bulletShift);
		const topPt = t.y + body.insets.top + anchorPt + g.topPt + first.spaceBefore;
		const rightPt = t.x + t.width - body.insets.right;
		// The box in pixels. The editor draws a pinned title's lines at its saved
		// `left` with the canvas text alignment, so `left` is the aligned edge (the
		// box's centre for centred text, its right edge for right-aligned) and
		// `right` keeps the box width: width - left - right (converter.ts, both ways).
		const boxLeft = f.offsetX + leftPt * f.scale;
		// The editor draws the first line with its middle at `top` (canvas textBaseline
		// "middle", title-engine.ts), so `top` is half a line below the line box's top.
		const lineTop = f.offsetY + topPt * f.scale + (size * f.scale * lineHeightOf(first, size)) / 2;
		const boxRight = f.offsetX + rightPt * f.scale;
		const align = first.align === "justify" ? "left" : first.align;
		const lineLeft = align === "center" ? (boxLeft + boxRight) / 2 : align === "right" ? boxRight : boxLeft;
		const { left, top } = turnedAnchor(lineLeft, lineTop, t, f);
		const boxWidth = Math.max(1, boxRight - boxLeft);
		const text = g.paragraphs
			.map(paragraphText)
			.join("\n")
			.replace(/\n+$/, "");
		const face = s.b.face(g.main.font);
		// Text that runs past its box still covers what it runs over.
		const area = areaOf({ ...t, height: Math.max(t.height, body.insets.top + body.insets.bottom + totalPt) }, f);
		const runs = groupRuns(g, s.b.boldWeights, f.scale, (font) => s.b.font(font));
		const clipId = push(s, depth, "text", "text", name, area, clipBase(s, {
			...(g.main.alpha < 1 ? { opacity: r4(g.main.alpha) } : {}),
			...rotation(t),
			asset: {
				type: "rich-text",
				text,
				font: {
					family: face.family,
					size: r1(size * f.scale),
					color: g.main.color,
					weight: g.main.bold ? boldWeight(g.main.font, face.weight, s.b.boldWeights) : (face.weight ?? 400),
					style: g.main.italic || face.italic ? "italic" : "normal",
				},
				align: { horizontal: align, vertical: "top" },
				style: { lineHeight: r4(lineHeightOf(first, size)) },
				left: Math.round(left),
				top: Math.round(top),
				right: Math.round(f.width - Math.round(left) - boxWidth),
			},
		}));
		const ext: TextExt = {
			...(runs.length ? { styledRuns: { text, runs } } : {}),
			...(g.paragraphs.length > 1 && g.gapPt ? { paragraphSpacing: r1(g.gapPt * f.scale) } : {}),
			// PowerPoint cuts a word wider than its box (a long word in a small circle);
			// the editor lets it run over unless told. Only where a word may not fit.
			...(body.wrap && longestWordPt(g) > boxWidth / f.scale ? { breakWords: true as const } : {}),
			// A bulleted paragraph's text starts at the paragraph's margin, on every line:
			// PowerPoint's tab stop after the bullet, which sits bulletShift left of it.
			...(first.bullet && align === "left" ? { hangBullets: true as const, ...(bulletShift > 0 ? { bulletTab: r1(bulletShift * f.scale) } : {}) } : {}),
		};
		if (Object.keys(ext).length) s.b.textExt.set(clipId, ext);
	}
}

/** A shape's fill and outline as one clip: a `shape` clip when it is a plain rectangle or circle, else SVG. */
function addShapeFill(s: SceneCtx, depth: number, name: string, geometry: PptxGeometry, fill: PptxFill, line: PptxLine | null, t: PptxTransform) {
	const f = s.b.frame;
	const box = boxPx(t, f);
	const visibleFill = fill.type === "solid" || fill.type === "gradient";
	if (!visibleFill && !line) return;
	const plainRect = geometry.type === "preset" && (geometry.name === "rect" || geometry.name === "roundRect");
	const plainCircle = geometry.type === "preset" && geometry.name === "ellipse" && Math.abs(box.w - box.h) < 1;
	// A shape clip is drawn at a base size and scaled to its box, and its outline is
	// scaled with it (a 0.75 pt line on a wide box came out 10 px thick, thicker on
	// two sides than the other two). An outlined shape is SVG, whose line keeps its width.
	if (fill.type === "solid" && (plainRect || plainCircle) && !t.flipH && !t.flipV && !line) {
		const corner = geometry.type === "preset" && geometry.name === "roundRect" ? r1((geometry.adjust.adj ?? 16667) / 100000 * Math.min(box.w, box.h)) : 0;
		const place = centred(box, f);
		push(s, depth, "graphic", "shape", name, areaOf(t, f), clipBase(s, {
			...place,
			...rotation(t),
			asset: {
				type: "shape",
				shape: plainCircle ? "circle" : "rectangle",
				width: place.width,
				height: place.height,
				fill: { color: fill.color, opacity: r4(fill.alpha) },
				...(plainCircle
					? { circle: { radius: Math.round(place.width / 2) } }
					: { rectangle: { width: place.width, height: place.height, cornerRadius: corner } }),
			},
		}));
		return;
	}
	if (isLineGeometry(geometry)) {
		addLine(s, depth, name, line, t);
		return;
	}
	const w = Math.max(1, box.w);
	const h = Math.max(1, box.h);
	const { el, approximated } = shapeElement(geometry, w, h);
	if (approximated) s.b.notes.push({ slide: s.slide.number, item: name, code: "shape_approximated" });
	const paint = svgPaint(fill, w, h, s.b.nextId());
	const flip = t.flipH || t.flipV ? ` transform="translate(${t.flipH ? r1(w) : 0} ${t.flipV ? r1(h) : 0}) scale(${t.flipH ? -1 : 1} ${t.flipV ? -1 : 1})"` : "";
	// An outline is centred on the shape's edge: the SVG reaches half of it past the
	// box on every side, as the editor draws nothing outside a graphic's box.
	const pad = line ? Math.max(0.5, line.width * f.scale) / 2 : 0;
	const vw = r1(w + pad * 2);
	const vh = r1(h + pad * 2);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${r1(-pad)} ${r1(-pad)} ${vw} ${vh}" width="${vw}" height="${vh}" preserveAspectRatio="none" overflow="visible">${paint.defs ? `<defs>${paint.defs}</defs>` : ""}<g${flip}>${el(`${paint.attr}${svgStroke(line, f.scale)}`)}</g></svg>`;
	const outer: Box = { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
	push(s, depth, "graphic", "svg", name, areaOf(t, f, line ? line.width * f.scale : 0), clipBase(s, { ...centred(outer, f), ...rotation(t), asset: { type: "svg", src: svgDataUrl(svg) } }));
}

/** A line or connector: drawn corner to corner of its box (flips decide which corners), with arrowheads. */
function addLine(s: SceneCtx, depth: number, name: string, line: PptxLine | null, t: PptxTransform) {
	if (!line) return;
	const f = s.b.frame;
	const box = boxPx(t, f);
	const sw = Math.max(0.5, line.width * f.scale);
	const pad = Math.max(2, sw * 3);
	const w = box.w + pad * 2;
	const h = box.h + pad * 2;
	let x1 = pad;
	let y1 = pad;
	let x2 = pad + box.w;
	let y2 = pad + box.h;
	if (t.flipH) [x1, x2] = [x2, x1];
	if (t.flipV) [y1, y2] = [y2, y1];
	const head = line.headEnd !== "none" ? "h" : "";
	const tail = line.tailEnd !== "none" ? "t" : "";
	const defs = [head ? arrowMarker(`${s.b.nextId()}h`, line.color) : "", tail ? arrowMarker(`${s.b.nextId()}t`, line.color) : ""];
	const headId = head ? /id="([^"]+)"/.exec(defs[0]!)?.[1] : null;
	const tailId = tail ? /id="([^"]+)"/.exec(defs[1]!)?.[1] : null;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r1(w)} ${r1(h)}" width="${r1(w)}" height="${r1(h)}" preserveAspectRatio="none" overflow="visible">${head || tail ? `<defs>${defs.join("")}</defs>` : ""}<line x1="${r1(x1)}" y1="${r1(y1)}" x2="${r1(x2)}" y2="${r1(y2)}"${svgStroke(line, f.scale)} stroke-linecap="round"${headId ? ` marker-start="url(#${headId})"` : ""}${tailId ? ` marker-end="url(#${tailId})"` : ""}/></svg>`;
	const padded: Box = { x: box.x - pad, y: box.y - pad, w, h };
	push(s, depth, "graphic", "svg", name, areaOf(t, f, pad), clipBase(s, { ...centred(padded, f), ...rotation(t), asset: { type: "svg", src: svgDataUrl(svg) } }));
}

/**
 * A picture frame's outline as one SVG path in its w × h box, or null for a
 * plain rectangle (or a preset we only approximate, which draws as one).
 */
export function pictureOutline(geometry: PptxGeometry, w: number, h: number): PictureOutline | null {
	if (geometry.type === "preset" && (geometry.name === "rect" || geometry.name === "flowChartProcess")) return null;
	const width = Math.max(1, w);
	const height = Math.max(1, h);
	const { el, approximated } = shapeElement(geometry, width, height);
	if (approximated) return null;
	const markup = el("");
	let scaleX = 1;
	let scaleY = 1;
	const parts: string[] = [];
	const num = (attrs: string, name: string) => Number(new RegExp(`\\b${name}="([-\\d.e]+)"`).exec(attrs)?.[1] ?? 0);
	for (const m of markup.matchAll(/<(rect|ellipse|polygon|path)\b([^>]*?)\/>/g)) {
		const [, tag, attrs] = m as unknown as [string, string, string];
		if (tag === "path") {
			parts.push(/\bd="([^"]+)"/.exec(attrs)?.[1] ?? "");
			const sc = /scale\(([-\d.e]+)[ ,]+([-\d.e]+)\)/.exec(attrs);
			if (sc) {
				scaleX = Number(sc[1]);
				scaleY = Number(sc[2]);
			}
		} else if (tag === "polygon") {
			const pts = (/\bpoints="([^"]+)"/.exec(attrs)?.[1] ?? "").trim().split(/\s+/);
			if (pts.length >= 3) parts.push(`M${pts.join("L").replace(/,/g, " ")}Z`);
		} else if (tag === "ellipse") {
			const cx = num(attrs, "cx");
			const cy = num(attrs, "cy");
			const rx = num(attrs, "rx");
			const ry = num(attrs, "ry");
			parts.push(`M${r1(cx - rx)} ${r1(cy)}A${r1(rx)} ${r1(ry)} 0 1 1 ${r1(cx + rx)} ${r1(cy)}A${r1(rx)} ${r1(ry)} 0 1 1 ${r1(cx - rx)} ${r1(cy)}Z`);
		} else {
			const rw = num(attrs, "width");
			const rh = num(attrs, "height");
			const rx = num(attrs, "rx");
			parts.push(rx > 0 ? cornerPoints(rw, rh, rx) : `M0 0H${r1(rw)}V${r1(rh)}H0Z`);
		}
	}
	const d = parts.filter(Boolean).join(" ");
	return d ? { d, width, height, scaleX, scaleY } : null;
}

async function addPicture(
	s: SceneCtx,
	depth: number,
	name: string,
	media: string,
	t: PptxTransform,
	crop: PptxAssetRequest["crop"],
	alpha: number,
	frame: PptxGeometry | null = null,
) {
	const shape = frame ? pictureOutline(frame, t.width, t.height) : null;
	const url = await s.b.store(media, "picture", name, crop, shape);
	if (!url) {
		s.b.notes.push({ slide: s.slide.number, item: name, code: "media_missing" });
		return;
	}
	const f = s.b.frame;
	const flip = t.flipH || t.flipV ? { flip: { horizontal: t.flipH, vertical: t.flipV } } : null;
	const angle = Math.round(t.rotation * 100) / 100;
	const transform = angle || flip ? { transform: { ...(angle ? { rotate: { angle } } : {}), ...(flip ?? {}) } } : {};
	push(s, depth, "media", "picture", name, areaOf(t, f), clipBase(s, {
		position: "center",
		scale: 1,
		fit: "stretch",
		openreelZone: zoneOf(boxPx(t, f), f),
		...(alpha < 1 ? { opacity: r4(alpha) } : {}),
		...transform,
		asset: { type: "image", src: url },
	}));
}

async function addItem(s: SceneCtx, depth: number, item: PptxItem) {
	const f = s.b.frame;
	switch (item.kind) {
		case "shape": {
			addShapeFill(s, depth, item.name, item.geometry, item.fill, item.line, item.transform);
			if (item.fill.type === "picture") {
				await addPicture(s, depth, item.name, item.fill.media, item.transform, null, 1, item.geometry);
			}
			if (item.text) addText(s, depth, item.name, item.text, item.transform);
			return;
		}
		case "picture": {
			if (!item.browserCanShow) return;
			// A frame we cannot draw keeps the picture square, and says so.
			if (item.geometry.type === "preset" && item.geometry.name !== "rect" && shapeElement(item.geometry, 100, 100).approximated) {
				s.b.notes.push({ slide: s.slide.number, item: item.name, code: "picture_frame_shape" });
			}
			const anyCrop = item.crop.left || item.crop.top || item.crop.right || item.crop.bottom;
			await addPicture(s, depth, item.name, item.media, item.transform, anyCrop ? item.crop : null, item.alpha, item.geometry);
			if (item.line) addShapeFill(s, depth, item.name, item.geometry, { type: "none" }, item.line, item.transform);
			return;
		}
		case "frame": {
			// A chart the reader could read is drawn from its data (stage 5); else its picture.
			if (item.chart) {
				const box = boxPx(item.transform, f);
				const svg = chartToSvg(item.chart, box.w, box.h, f.scale, s.b.font(item.chart.font));
				push(s, depth, "graphic", "svg", item.name, areaOf(item.transform, f), clipBase(s, { ...centred(box, f), ...rotation(item.transform), asset: { type: "svg", src: svgDataUrl(svg) } }));
				return;
			}
			if (item.fallback) await addPicture(s, depth, item.name, item.fallback, item.transform, null, 1);
			return;
		}
		case "media": {
			const src = item.media ? await s.b.store(item.media, item.mediaKind, item.name, null) : item.url && /^https?:/i.test(item.url) ? item.url : null;
			if (!src) {
				s.b.notes.push({ slide: s.slide.number, item: item.name, code: "media_missing" });
				return;
			}
			if (item.mediaKind === "audio") {
				push(s, depth, "audio", "audio", item.name, null, clipBase(s, { asset: { type: "audio", src, volume: 1 } }));
				return;
			}
			push(s, depth, "media", "video", item.name, areaOf(item.transform, f), clipBase(s, {
				position: "center",
				scale: 1,
				fit: "stretch",
				openreelZone: zoneOf(boxPx(item.transform, f), f),
				...rotation(item.transform),
				asset: { type: "video", src, volume: 1 },
			}));
			return;
		}
		case "table": {
			// PowerPoint lays a table out by its own column widths and row heights,
			// whatever the frame's size says (Google Slides writes a 236 pt square
			// there for every table); the frame only places its corner.
			const sx = item.columns.some((c) => c > 0) ? 1 : item.transform.width / Math.max(1, item.columns.length);
			const sy = item.rows.some((r) => r.height > 0) ? 1 : item.transform.height / Math.max(1, item.rows.length);
			let y = item.transform.y;
			// Border lines in points from the table's corner, drawn once over all the cells.
			// A line is centred on its edge; the SVG reaches half the thickest line past the table
			// on every side, as the editor draws nothing outside a graphic's box.
			const edges: [PptxLine, number, number, number, number][] = [];
			const edge = (line: PptxLine | null | undefined, x1: number, y1: number, x2: number, y2: number) => {
				if (line) edges.push([line, x1, y1, x2, y2]);
			};
			item.rows.forEach((row, ri) => {
				let x = item.transform.x;
				let ci = 0;
				for (const cell of row.cells) {
					const colW = item.columns.slice(ci, ci + cell.colSpan).reduce((a, b) => a + b, 0) * sx;
					const rowH = item.rows.slice(ri, ri + cell.rowSpan).reduce((a, r) => a + r.height, 0) * sy;
					if (!cell.merged) {
						const t: PptxTransform = { x, y, width: colW, height: rowH, rotation: 0, flipH: false, flipV: false };
						const cellName = `${item.name} r${ri + 1}c${ci + 1}`;
						addShapeFill(s, depth, cellName, { type: "preset", name: "rect", adjust: {} }, cell.fill, null, t);
						if (cell.text) addText(s, depth, cellName, cell.text, t);
						const b = cell.borders;
						if (b) {
							edge(b.top, x, y, x + colW, y);
							edge(b.bottom, x, y + rowH, x + colW, y + rowH);
							edge(b.left, x, y, x, y + rowH);
							edge(b.right, x + colW, y, x + colW, y + rowH);
						}
					}
					x += (item.columns[ci] ?? 0) * sx;
					ci += 1;
				}
				y += row.height * sy;
			});
			if (edges.length) {
				const pad = Math.max(...edges.map(([line]) => line.width)) / 2;
				const ox = item.transform.x - pad;
				const oy = item.transform.y - pad;
				const lines = edges.map(
					([line, x1, y1, x2, y2]) =>
						`<line x1="${r1((x1 - ox) * f.scale)}" y1="${r1((y1 - oy) * f.scale)}" x2="${r1((x2 - ox) * f.scale)}" y2="${r1((y2 - oy) * f.scale)}"${svgStroke(line, f.scale)} stroke-linecap="square"/>`,
				);
				const width = item.columns.reduce((a, b) => a + b, 0) * sx + pad * 2;
				const height = item.rows.reduce((a, r) => a + r.height, 0) * sy + pad * 2;
				const t: PptxTransform = { x: ox, y: oy, width, height, rotation: 0, flipH: false, flipV: false };
				const box = boxPx(t, f);
				const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r1(box.w)} ${r1(box.h)}" width="${r1(box.w)}" height="${r1(box.h)}" preserveAspectRatio="none" overflow="visible">${lines.join("")}</svg>`;
				push(s, depth, "graphic", "svg", `${item.name} borders`, areaOf(t, f), clipBase(s, { ...centred(box, f), asset: { type: "svg", src: svgDataUrl(svg) } }));
			}
			return;
		}
	}
}

async function addBackground(s: SceneCtx, fill: PptxFill, deck: { width: number; height: number }) {
	const f = s.b.frame;
	const full: PptxTransform = {
		x: -f.offsetX / f.scale,
		y: -f.offsetY / f.scale,
		width: f.width / f.scale,
		height: f.height / f.scale,
		rotation: 0,
		flipH: false,
		flipV: false,
	};
	const name = `Slide ${s.slide.number} background`;
	if (fill.type === "picture") {
		const slideArea: PptxTransform = { x: 0, y: 0, width: deck.width, height: deck.height, rotation: 0, flipH: false, flipV: false };
		const before = s.items.length;
		await addPicture(s, -1, name, fill.media, slideArea, null, 1);
		// Nothing is added when the picture could not be stored (a note says so).
		for (let i = before; i < s.items.length; i++) s.items[i]!.kind = "background";
		return;
	}
	if (fill.type === "none") return;
	const before = s.items.length;
	addShapeFill(s, -1, name, { type: "preset", name: "rect", adjust: {} }, fill, null, full);
	for (let i = before; i < s.items.length; i++) s.items[i]!.kind = "background";
}

function transitionFor(slide: PptxSlide): string | null {
	if (!slide.transition) return null;
	const mapped = TRANSITIONS[slide.transition.type];
	return mapped === undefined ? "fade" : mapped;
}

/** The deck as a template: one scene per slide, every item its own clip. */
export async function pptxScenesToEdit(deck: PptxScenes, options: PptxToEditOptions): Promise<PptxImportResult> {
	const size = options.width && options.height ? { width: options.width, height: options.height } : defaultVideoSize(deck);
	const frame = frameFor(deck, size.width, size.height);
	const b = new EditBuilder(frame, options.assetUrl, (p) => deck.readMedia(p));
	b.boldWeights = deck.boldWeights ?? {};
	b.measureText = options.measureText ?? null;
	const slideSeconds = options.slideSeconds && options.slideSeconds > 0 ? options.slideSeconds : 5;
	const from = options.slides?.from ?? 1;
	const to = options.slides?.to ?? deck.slides.length;

	const scenes: PptxImportScene[] = [];
	let hiddenSkipped = 0;
	let start = 0;
	const chosen = deck.slides.filter((sl) => sl.number >= from && sl.number <= to);
	for (let i = 0; i < chosen.length; i++) {
		const slide = chosen[i]!;
		options.onSlide?.(i, chosen.length);
		if (slide.hidden && !options.includeHidden) {
			hiddenSkipped++;
			continue;
		}
		let length = slide.advanceAfterMs && slide.advanceAfterMs > 0 ? slide.advanceAfterMs / 1000 : slideSeconds;
		// Spoken first: the scene's length has to be known before its clips are made.
		const speech = options.narrate && slide.notes.trim() ? await options.narrate({ number: slide.number, notes: slide.notes }) : null;
		if (speech) length = Math.max(length, speech.seconds + NARRATION_TAIL_SECONDS);
		const s: SceneCtx = {
			b,
			slide,
			start,
			length,
			transitionIn: scenes.length > 0 ? transitionFor(slide) : null,
			items: [],
			n: { value: 0 },
			role: "background",
			pending: [],
		};
		await addBackground(s, slide.background, deck);
		for (let d = 0; d < slide.items.length; d++) {
			const item = slide.items[d]!;
			s.role = roleOf(item);
			s.group = item.groups.length ? `${d0Of(slide.items, d)}:${item.groups[0]}` : undefined;
			// Groups are flattened; the clip keeps where it came from in its name (P5).
			await addItem(s, d, item.groups.length ? { ...item, name: [...item.groups, item.name].join(" / ") } : item);
		}
		s.group = undefined;
		mergeGroupVectors(s);
		b.place(s.pending);
		if (speech) {
			const id = `pptx-${slide.number}-narration`;
			b.narration ??= { key: "narration", rank: 0, id: "pptx-lane-narration", name: "Narration", clips: [] };
			b.narration.clips.push({
				id,
				asset: { type: "audio", src: speech.src, volume: 1 },
				start: r4(start),
				length: r4(speech.seconds),
			});
			s.items.push({ clipId: id, kind: "audio", name: "Narration" });
		}
		scenes.push({
			slide: slide.number,
			start,
			length,
			notes: slide.notes,
			items: s.items,
			...(speech ? { narrationSeconds: r4(speech.seconds) } : {}),
		});
		start += length;
	}

	const first = deck.slides.find((sl) => !sl.hidden || options.includeHidden)?.background;
	const timelineBackground = first?.type === "solid" ? first.color : first?.type === "gradient" ? (first.stops[0]?.color ?? "#000000") : "#000000";

	const deckNotes: PptxImportNote[] = deck.notes
		.filter((n) => scenes.some((sc) => sc.slide === n.slide))
		.map((n) => ({ slide: n.slide, item: n.item, code: n.code }));

	return {
		edit: {
			timeline: { background: timelineBackground, tracks: b.tracks() },
			output: { format: "mp4", fps: 30, size: { width: size.width, height: size.height } },
			merge: b.textExt.size
				? [{ find: OPENREEL_EXT_MERGE_KEY, replace: serializeExtensions({ v: EXT_SCHEMA_VERSION, clips: Object.fromEntries(b.textExt) }) }]
				: [],
		},
		scenes,
		notes: [...deckNotes, ...b.notes],
		fontsReplaced: [...b.fontsReplaced].map(([from, to]) => ({ from, to })),
		hiddenSkipped,
	};
}

/**
 * Where a run of items from one top-level group starts: two groups that
 * happen to share a name stay apart, since the key is the run's first index.
 */
function d0Of(items: readonly PptxItem[], d: number): number {
	const top = items[d]?.groups[0];
	let i = d;
	while (i > 0 && items[i - 1]?.groups[0] === top) i--;
	return i;
}

/** Keys of an imported vector clip that a merged SVG reproduces; any other (an animation, a mask) keeps the clip apart. */
const MERGEABLE_KEYS = new Set(["start", "length", "transition", "position", "offset", "width", "height", "transform", "asset"]);

/** A vector clip's markup and where it sits, pixels, or null when it is not one a merge can hold. */
function vectorPart(p: Pending, f: Frame): { svg: string; cx: number; cy: number; w: number; h: number; angle: number } | null {
	if (p.category !== "graphic" || !p.group) return null;
	const c = p.clip as { position?: unknown; offset?: { x: number; y: number }; width?: number; height?: number; transform?: { rotate?: { angle?: number } } & Record<string, unknown>; asset?: Record<string, unknown> };
	if (Object.keys(c).some((k) => !MERGEABLE_KEYS.has(k))) return null;
	if (c.position !== "center" || !c.offset || !c.width || !c.height) return null;
	if (c.transform && Object.keys(c.transform).some((k) => k !== "rotate")) return null;
	const w = c.width;
	const h = c.height;
	const a = c.asset ?? {};
	let svg: string | null = null;
	if (a.type === "svg" && typeof a.src === "string" && a.src.startsWith("data:image/svg+xml;utf8,")) {
		svg = decodeURIComponent(a.src.slice("data:image/svg+xml;utf8,".length));
	} else if (a.type === "shape") {
		const fill = a.fill as { color?: string; opacity?: number } | undefined;
		const paint = `fill="${fill?.color ?? "#000000"}"${fill?.opacity != null && fill.opacity < 1 ? ` fill-opacity="${fill.opacity}"` : ""}`;
		const corner = (a.rectangle as { cornerRadius?: number } | undefined)?.cornerRadius ?? 0;
		const body = a.shape === "circle" ? `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}" ${paint}/>` : `<rect width="${w}" height="${h}"${corner ? ` rx="${corner}"` : ""} ${paint}/>`;
		svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" overflow="visible">${body}</svg>`;
	}
	if (!svg || !svg.startsWith("<svg")) return null;
	return { svg, cx: (0.5 + c.offset.x) * f.width, cy: (0.5 - c.offset.y) * f.height, w, h, angle: c.transform?.rotate?.angle ?? 0 };
}

/**
 * A PowerPoint icon is a group of a few plain shapes, and a slide of icons
 * (Rutland slide 36: 80 icons, 382 parts) came in as one clip a part, which
 * the editor draws one by one each frame (the Claude artifact's page ran out
 * and closed). Back-to-back vector clips of one top-level group become one
 * SVG clip in their place, each part drawn where it was, turned as it was.
 */
export function mergeGroupVectors(s: Pick<SceneCtx, "b" | "pending" | "items">): void {
	const f = s.b.frame;
	const out: Pending[] = [];
	const dropped = new Set<string>();
	let i = 0;
	while (i < s.pending.length) {
		const first = s.pending[i]!;
		const run: { p: Pending; v: NonNullable<ReturnType<typeof vectorPart>> }[] = [];
		const v0 = vectorPart(first, f);
		if (v0) {
			run.push({ p: first, v: v0 });
			for (let j = i + 1; j < s.pending.length; j++) {
				const next = s.pending[j]!;
				if (next.group !== first.group) break;
				const v = vectorPart(next, f);
				if (!v || (next.clip as { transition?: unknown }).transition !== (first.clip as { transition?: unknown }).transition) break;
				run.push({ p: next, v });
			}
		}
		if (run.length < 2) {
			out.push(first);
			i++;
			continue;
		}
		let x0 = Infinity;
		let y0 = Infinity;
		let x1 = -Infinity;
		let y1 = -Infinity;
		for (const { v } of run) {
			const rad = (v.angle * Math.PI) / 180;
			const hw = (Math.abs(Math.cos(rad)) * v.w + Math.abs(Math.sin(rad)) * v.h) / 2;
			const hh = (Math.abs(Math.sin(rad)) * v.w + Math.abs(Math.cos(rad)) * v.h) / 2;
			x0 = Math.min(x0, v.cx - hw);
			y0 = Math.min(y0, v.cy - hh);
			x1 = Math.max(x1, v.cx + hw);
			y1 = Math.max(y1, v.cy + hh);
		}
		// Offsets are kept to 1/10000 of the frame, a tenth of a pixel: not a pixel more of box for that.
		const bx = Math.floor(x0 + 0.25);
		const by = Math.floor(y0 + 0.25);
		const box: Box = { x: bx, y: by, w: Math.ceil(x1 - 0.25) - bx, h: Math.ceil(y1 - 0.25) - by };
		const parts = run.map(({ v }) => {
			const x = r1(v.cx - v.w / 2 - box.x);
			const y = r1(v.cy - v.h / 2 - box.y);
			const placed = v.svg.replace(/^<svg\b([^>]*)>/, (_m, attrs: string) => `<svg${attrs.replace(/\s(width|height|x|y)="[^"]*"/g, "")} x="${x}" y="${y}" width="${v.w}" height="${v.h}">`);
			return v.angle ? `<g transform="rotate(${v.angle} ${r1(v.cx - box.x)} ${r1(v.cy - box.y)})">${placed}</g>` : placed;
		});
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box.w} ${box.h}" width="${box.w}" height="${box.h}" preserveAspectRatio="none" overflow="visible">${parts.join("")}</svg>`;
		const { position: _p, offset: _o, width: _w, height: _h, transform: _t, asset: _a, ...rest } = first.clip;
		let area: Box | null = box;
		for (const { p } of run) if (!p.area) area = null;
		out.push({ ...first, area, clip: { ...rest, ...centred(box, f), asset: { type: "svg", src: svgDataUrl(svg) } } });
		for (const { p } of run.slice(1)) dropped.add(p.id);
		const item = s.items.find((it) => it.clipId === first.id);
		if (item) {
			item.kind = "svg";
			item.name = item.name.split(" / ")[0] ?? item.name;
		}
		i += run.length;
	}
	if (!dropped.size) return;
	s.pending.splice(0, s.pending.length, ...out.map((p, n) => ({ ...p, order: n })));
	for (let k = s.items.length - 1; k >= 0; k--) if (dropped.has(s.items[k]!.clipId)) s.items.splice(k, 1);
}

/** For a test or a log: a short line per clip ("2 Title 1 text"). */
export function describeImport(result: PptxImportResult): string[] {
	return result.scenes.flatMap((sc) => sc.items.map((it) => `${sc.slide} ${it.name} ${it.kind}`));
}
