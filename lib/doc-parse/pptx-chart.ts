/**
 * A PowerPoint chart part (ppt/charts/chartN.xml) read as data, so the import
 * can draw it as a vector picture of its own instead of leaving it out.
 *
 * Reads the numbers the deck keeps beside the chart (the `c:strCache` /
 * `c:numCache` copies of the workbook), never the embedded workbook. Column,
 * bar, line, area, pie and doughnut charts, clustered or stacked; a chart of
 * another kind (scatter, bubble, radar, stock, surface…) reads as null and the
 * caller keeps its fallback picture, if any.
 */

import type { XmlDocument, XmlElement, XmlNode } from "./xml";

export type PptxChartKind = "column" | "bar" | "line" | "area" | "pie" | "doughnut";

export type PptxChartSeries = {
	name: string;
	/** This series' kind: a combo chart mixes columns and lines. */
	kind: PptxChartKind;
	values: (number | null)[];
	/** "#rrggbb", from the deck or the theme's accents in order. */
	color: string;
	/** Per point, for pie and doughnut slices (and a bar coloured on its own). */
	pointColors: (string | null)[];
	/** Line charts: whether points get a marker. */
	markers: boolean;
};

export type PptxChart = {
	/** The kind of the first series (the chart's main kind). */
	kind: PptxChartKind;
	grouping: "clustered" | "stacked" | "percentStacked";
	title: string | null;
	categories: string[];
	series: PptxChartSeries[];
	legend: "right" | "left" | "top" | "bottom" | null;
	/** Value labels on the bars / points / slices. */
	showValues: boolean;
	/** Pie and doughnut: labels as percentages. */
	showPercent: boolean;
	/** The value axis: fixed ends when the deck sets them, its number format, and whether it is drawn. */
	axis: { min: number | null; max: number | null; percent: boolean; visible: boolean; gridlines: boolean };
	categoryAxisVisible: boolean;
	/** Doughnut hole, fraction of the radius (0–0.9). */
	hole: number;
	/** "#rrggbb" for labels: the theme's text colour. */
	textColor: string;
	/** The theme's body font, which chart text uses. */
	font: string;
};

/** What the reader needs from the deck: colours resolved through its theme. */
export type PptxChartColors = {
	/** The solid colour a `c:spPr` paints with (its fill, else its line), or null. */
	fillOf(spPr: XmlElement | undefined): string | null;
	/** The theme accent for the nth series or slice (accent1…6, cycling). */
	accent(index: number): string;
	textColor: string;
	font: string;
};

type El = XmlElement & { nodeName: string };

function kids(el: XmlElement | XmlDocument | undefined | null, name?: string): El[] {
	const out: El[] = [];
	const nodes = (el as { childNodes?: ArrayLike<XmlNode> } | null | undefined)?.childNodes;
	if (!nodes) return out;
	for (let i = 0; i < nodes.length; i++) {
		const n = nodes[i] as El;
		if (n.nodeType !== 1) continue;
		if (!name || n.nodeName === name) out.push(n);
	}
	return out;
}

function kid(el: XmlElement | XmlDocument | undefined | null, name: string): El | undefined {
	return kids(el, name)[0];
}

function at(el: XmlElement | XmlDocument | undefined | null, ...names: string[]): El | undefined {
	let cur: XmlElement | XmlDocument | undefined | null = el;
	for (const n of names) {
		cur = kid(cur, n);
		if (!cur) return undefined;
	}
	return cur as El;
}

function val(el: XmlElement | undefined): string | null {
	return el?.getAttribute("val") ?? null;
}

/** A `<c:x val="1"/>` flag; absent means the schema's default, which is true for most. */
function flag(el: XmlElement | undefined, absent: boolean): boolean {
	if (!el) return absent;
	const v = el.getAttribute("val");
	return v == null ? true : v === "1" || v === "true";
}

/** The points of a cache (`c:strCache` or `c:numCache`) by index, ptCount long. */
function cachePoints(cache: El | undefined): (string | null)[] {
	if (!cache) return [];
	const count = Number(val(kid(cache, "c:ptCount")) ?? 0);
	const pts = kids(cache, "c:pt");
	const n = Math.max(count, ...pts.map((p) => Number(p.getAttribute("idx") ?? 0) + 1), 0);
	const out: (string | null)[] = new Array(n).fill(null);
	for (const p of pts) {
		const i = Number(p.getAttribute("idx") ?? -1);
		if (i >= 0 && i < n) out[i] = kid(p, "c:v")?.textContent ?? null;
	}
	return out;
}

/** The cache under a reference or literal (`c:strRef`, `c:numRef`, `c:multiLvlStrRef`, `c:strLit`, `c:numLit`). */
function cacheOf(el: El | undefined): El | undefined {
	if (!el) return undefined;
	for (const ref of kids(el)) {
		switch (ref.nodeName) {
			case "c:strRef":
				return kid(ref, "c:strCache");
			case "c:numRef":
				return kid(ref, "c:numCache");
			case "c:multiLvlStrRef": {
				// Several label rows: the innermost (first) level names each point.
				return at(ref, "c:multiLvlStrCache", "c:lvl");
			}
			case "c:strLit":
			case "c:numLit":
				return ref;
		}
	}
	return undefined;
}

function textOf(el: El | undefined): string {
	if (!el) return "";
	const ts = el.getElementsByTagName("a:t");
	const parts: string[] = [];
	for (let i = 0; i < ts.length; i++) parts.push(ts[i]!.textContent ?? "");
	return parts.join("").trim();
}

const KIND_OF: Record<string, PptxChartKind | "barDir"> = {
	"c:barChart": "barDir",
	"c:bar3DChart": "barDir",
	"c:lineChart": "line",
	"c:line3DChart": "line",
	"c:areaChart": "area",
	"c:area3DChart": "area",
	"c:pieChart": "pie",
	"c:pie3DChart": "pie",
	"c:ofPieChart": "pie",
	"c:doughnutChart": "doughnut",
};

const LEGEND: Record<string, PptxChart["legend"]> = { r: "right", l: "left", t: "top", b: "bottom", tr: "right" };

export function readPptxChart(doc: XmlDocument, colors: PptxChartColors): PptxChart | null {
	const chart = at(doc, "c:chartSpace", "c:chart");
	const plot = kid(chart, "c:plotArea");
	if (!plot) return null;

	const groups = kids(plot).filter((el) => el.nodeName in KIND_OF);
	if (groups.length === 0) return null;
	// A kind we do not draw anywhere in the plot: the whole chart stays a picture.
	if (kids(plot).some((el) => /Chart$/.test(el.nodeName) && !(el.nodeName in KIND_OF))) return null;

	const series: PptxChartSeries[] = [];
	let categories: string[] = [];
	let grouping: PptxChart["grouping"] = "clustered";
	let showValues = false;
	let showPercent = false;
	let hole = 0;
	let seriesIndex = 0;
	for (const group of groups) {
		const mapped = KIND_OF[group.nodeName]!;
		const kind: PptxChartKind = mapped === "barDir" ? (val(kid(group, "c:barDir")) === "bar" ? "bar" : "column") : mapped;
		if (series.length === 0) {
			const g = val(kid(group, "c:grouping"));
			grouping = g === "stacked" ? "stacked" : g === "percentStacked" ? "percentStacked" : "clustered";
			if (kind === "doughnut") hole = Math.min(0.9, Math.max(0, Number(val(kid(group, "c:holeSize")) ?? 50) / 100));
		}
		const groupLabels = kid(group, "c:dLbls");
		const pieLike = kind === "pie" || kind === "doughnut";
		// Pie charts colour each slice unless varyColors is off.
		const vary = pieLike && flag(kid(group, "c:varyColors"), true);
		for (const ser of kids(group, "c:ser")) {
			const labels = kid(ser, "c:dLbls") ?? groupLabels;
			if (flag(kid(labels, "c:showVal"), false)) showValues = true;
			if (flag(kid(labels, "c:showPercent"), false)) showPercent = true;
			const cats = cachePoints(cacheOf(kid(ser, "c:cat")));
			if (cats.length > categories.length) categories = cats.map((c, i) => c ?? String(i + 1));
			const values = cachePoints(cacheOf(kid(ser, "c:val"))).map((v) => {
				const n = v == null ? Number.NaN : Number(v);
				return Number.isFinite(n) ? n : null;
			});
			const tx = kid(ser, "c:tx");
			const named = cachePoints(cacheOf(tx))[0] ?? kid(tx, "c:v")?.textContent ?? null;
			const idx = Number(val(kid(ser, "c:idx")) ?? seriesIndex);
			const own = colors.fillOf(kid(ser, "c:spPr"));
			const pointColors: (string | null)[] = values.map((_, i) => (vary ? colors.accent(i) : null));
			for (const dPt of kids(ser, "c:dPt")) {
				const i = Number(val(kid(dPt, "c:idx")) ?? -1);
				const c = colors.fillOf(kid(dPt, "c:spPr"));
				if (i >= 0 && i < pointColors.length && c) pointColors[i] = c;
			}
			const marker = val(at(ser, "c:marker", "c:symbol"));
			series.push({
				name: named?.trim() || `Series ${seriesIndex + 1}`,
				kind,
				values,
				color: own ?? colors.accent(idx),
				pointColors,
				markers: kind === "line" && marker !== "none" && flag(kid(group, "c:marker"), true),
			});
			seriesIndex++;
		}
	}
	if (series.length === 0 || series.every((s) => s.values.every((v) => v == null))) return null;
	if (categories.length === 0) {
		const n = Math.max(...series.map((s) => s.values.length));
		categories = Array.from({ length: n }, (_, i) => String(i + 1));
	}

	const valAx = kid(plot, "c:valAx");
	const catAx = kid(plot, "c:catAx") ?? kid(plot, "c:dateAx");
	const scaling = kid(valAx, "c:scaling");
	const min = val(kid(scaling, "c:min"));
	const max = val(kid(scaling, "c:max"));
	const format = kid(valAx, "c:numFmt")?.getAttribute("formatCode") ?? "";

	const titleEl = kid(chart, "c:title");
	const autoTitleDeleted = flag(kid(chart, "c:autoTitleDeleted"), false);
	let title: string | null = titleEl ? textOf(titleEl) || null : null;
	// A title element with no text of its own: PowerPoint shows the only series' name.
	if (titleEl && !title && series.length === 1 && !autoTitleDeleted) title = series[0]!.name;

	const legendEl = kid(chart, "c:legend");
	return {
		kind: series[0]!.kind,
		grouping,
		title,
		categories,
		series,
		legend: legendEl ? (LEGEND[val(kid(legendEl, "c:legendPos")) ?? "r"] ?? "right") : null,
		showValues,
		showPercent,
		axis: {
			min: min != null && Number.isFinite(Number(min)) ? Number(min) : null,
			max: max != null && Number.isFinite(Number(max)) ? Number(max) : null,
			percent: grouping === "percentStacked" || format.includes("%"),
			visible: valAx ? !flag(kid(valAx, "c:delete"), false) : false,
			gridlines: Boolean(kid(valAx, "c:majorGridlines")),
		},
		categoryAxisVisible: catAx ? !flag(kid(catAx, "c:delete"), false) : false,
		hole,
		textColor: colors.textColor,
		font: colors.font,
	};
}
