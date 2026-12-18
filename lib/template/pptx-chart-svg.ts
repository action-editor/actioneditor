/**
 * A PowerPoint chart drawn as SVG from its data: columns, bars, lines, areas, pies and doughnuts, with the title,
 * legend, value axis, gridlines and value labels the deck asks for. The import
 * puts the drawing in an svg clip at the chart's place, so it moves, scales and
 * animates like any other clip.
 *
 * Sizes are in the video's pixels; `pxPerPt` turns PowerPoint's point sizes
 * (chart text is 10–14 pt) into them. Text is drawn with the family given and
 * the generic fallbacks: an SVG picture cannot load web fonts.
 */

import type { PptxChart, PptxChartSeries } from "@/lib/doc-parse/pptx-chart";

const LABEL_PT = 10.5;
const TITLE_PT = 14;
const GRID = "#d9d9d9";
const AXIS = "#bfbfbf";

function r1(n: number): number {
	return Math.round(n * 10) / 10;
}

function esc(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A rough width for a label: no font metrics outside a browser. */
function textWidth(text: string, size: number): number {
	return text.length * size * 0.55;
}

/** 1, 2, 2.5 or 5 times a power of ten, at least `raw`. */
function niceStep(raw: number): number {
	if (!(raw > 0)) return 1;
	const p = 10 ** Math.floor(Math.log10(raw));
	for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw - 1e-12) return m * p;
	return 10 * p;
}

function formatNumber(n: number, percent: boolean): string {
	if (percent) return `${Math.round(n * 100 * 10) / 10}%`;
	const abs = Math.abs(n);
	if (abs >= 1e9) return `${r1(n / 1e9)}B`;
	if (abs >= 1e6) return `${r1(n / 1e6)}M`;
	if (abs >= 1e4) return `${r1(n / 1e3)}K`;
	return String(Math.round(n * 100) / 100);
}

type Box = { x: number; y: number; w: number; h: number };

type Legend = { label: string; color: string; line: boolean }[];

function text(x: number, y: number, s: string, size: number, color: string, anchor: "start" | "middle" | "end", font: string, weight = 400): string {
	return `<text x="${r1(x)}" y="${r1(y)}" font-size="${r1(size)}" fill="${color}" text-anchor="${anchor}" dominant-baseline="central" font-family="${esc(font)}"${weight !== 400 ? ` font-weight="${weight}"` : ""}>${esc(s)}</text>`;
}

/** The legend's entries in a column (left / right) or a centred row (top / bottom); returns the space it took. */
function drawLegend(entries: Legend, where: NonNullable<PptxChart["legend"]>, area: Box, size: number, color: string, font: string, out: string[]): Box {
	const sw = size * 0.8;
	const gap = size * 0.5;
	if (where === "left" || where === "right") {
		const width = Math.min(area.w * 0.4, Math.max(...entries.map((e) => textWidth(e.label, size))) + sw + gap * 3);
		const rowH = size * 1.5;
		const x0 = where === "right" ? area.x + area.w - width + gap : area.x + gap;
		const y0 = area.y + area.h / 2 - (entries.length * rowH) / 2;
		entries.forEach((e, i) => {
			const cy = y0 + rowH * (i + 0.5);
			out.push(swatch(x0, cy, sw, e));
			out.push(text(x0 + sw + gap, cy, e.label, size, color, "start", font));
		});
		return where === "right" ? { ...area, w: area.w - width } : { ...area, x: area.x + width, w: area.w - width };
	}
	const widths = entries.map((e) => sw + gap + textWidth(e.label, size) + gap * 2);
	const total = widths.reduce((a, b) => a + b, 0);
	const rowH = size * 1.8;
	let x = area.x + Math.max(0, (area.w - total) / 2);
	const cy = where === "bottom" ? area.y + area.h - rowH / 2 : area.y + rowH / 2;
	entries.forEach((e, i) => {
		out.push(swatch(x, cy, sw, e));
		out.push(text(x + sw + gap, cy, e.label, size, color, "start", font));
		x += widths[i]!;
	});
	return where === "bottom" ? { ...area, h: area.h - rowH } : { ...area, y: area.y + rowH, h: area.h - rowH };
}

function swatch(x: number, cy: number, size: number, e: Legend[number]): string {
	return e.line
		? `<line x1="${r1(x)}" y1="${r1(cy)}" x2="${r1(x + size)}" y2="${r1(cy)}" stroke="${e.color}" stroke-width="${r1(size * 0.25)}"/>`
		: `<rect x="${r1(x)}" y="${r1(cy - size / 2)}" width="${r1(size)}" height="${r1(size)}" fill="${e.color}"/>`;
}

function arcPath(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
	// Angles from 12 o'clock, clockwise, in radians.
	const pt = (rad: number, a: number) => [cx + rad * Math.sin(a), cy - rad * Math.cos(a)] as const;
	const large = a1 - a0 > Math.PI ? 1 : 0;
	if (a1 - a0 >= Math.PI * 2 - 1e-6) {
		// A whole ring: two half arcs (one arc cannot close on itself).
		const mid = a0 + Math.PI;
		return `${arcPath(cx, cy, r, inner, a0, mid)} ${arcPath(cx, cy, r, inner, mid, a1)}`;
	}
	const [x0, y0] = pt(r, a0);
	const [x1, y1] = pt(r, a1);
	if (inner <= 0) return `M${r1(cx)} ${r1(cy)} L${r1(x0)} ${r1(y0)} A${r1(r)} ${r1(r)} 0 ${large} 1 ${r1(x1)} ${r1(y1)} Z`;
	const [ix1, iy1] = pt(inner, a1);
	const [ix0, iy0] = pt(inner, a0);
	return `M${r1(x0)} ${r1(y0)} A${r1(r)} ${r1(r)} 0 ${large} 1 ${r1(x1)} ${r1(y1)} L${r1(ix1)} ${r1(iy1)} A${r1(inner)} ${r1(inner)} 0 ${large} 0 ${r1(ix0)} ${r1(iy0)} Z`;
}

function drawPie(chart: PptxChart, plot: Box, size: number, font: string, out: string[]): void {
	const series = chart.series[0]!;
	const values = series.values.map((v) => (v != null && v > 0 ? v : 0));
	const total = values.reduce((a, b) => a + b, 0);
	if (total <= 0) return;
	const cx = plot.x + plot.w / 2;
	const cy = plot.y + plot.h / 2;
	const r = Math.min(plot.w, plot.h) * 0.46;
	const inner = chart.kind === "doughnut" ? r * chart.hole : 0;
	let a = 0;
	values.forEach((v, i) => {
		if (v <= 0) return;
		const a1 = a + (v / total) * Math.PI * 2;
		const color = series.pointColors[i] ?? series.color;
		out.push(`<path d="${arcPath(cx, cy, r, inner, a, a1)}" fill="${color}" stroke="#ffffff" stroke-width="${r1(size * 0.08)}"/>`);
		if (chart.showValues || chart.showPercent) {
			const mid = (a + a1) / 2;
			const lr = inner > 0 ? (r + inner) / 2 : r * 0.65;
			const label = chart.showPercent ? `${Math.round((v / total) * 100)}%` : formatNumber(v, false);
			out.push(text(cx + lr * Math.sin(mid), cy - lr * Math.cos(mid), label, size, "#ffffff", "middle", font, 600));
		}
		a = a1;
	});
}

/** Columns, bars, lines and areas on one value axis. */
function drawCartesian(chart: PptxChart, area: Box, size: number, font: string, out: string[]): void {
	const cats = chart.categories;
	const n = cats.length;
	if (n === 0) return;
	const horizontal = chart.kind === "bar";
	const stacked = chart.grouping !== "clustered";
	const percent = chart.grouping === "percentStacked";
	const barSeries = chart.series.filter((s) => s.kind === "column" || s.kind === "bar");
	const lineSeries = chart.series.filter((s) => s.kind === "line" || s.kind === "area");

	// Values as drawn: shares of each category's total when stacked to 100%.
	const totals = cats.map((_, i) => chart.series.reduce((sum, s) => sum + Math.abs(s.values[i] ?? 0), 0));
	const shown = (s: PptxChartSeries, i: number): number | null => {
		const v = s.values[i];
		if (v == null) return null;
		return percent ? (totals[i] ? v / totals[i]! : 0) : v;
	};

	// The range: stacks add up, positives and negatives apart.
	let lo = 0;
	let hi = 0;
	const stackGroups = [barSeries, lineSeries.filter((s) => s.kind === "area")];
	for (let i = 0; i < n; i++) {
		for (const group of stacked ? stackGroups : []) {
			let pos = 0;
			let neg = 0;
			for (const s of group) {
				const v = shown(s, i) ?? 0;
				if (v >= 0) pos += v;
				else neg += v;
			}
			hi = Math.max(hi, pos);
			lo = Math.min(lo, neg);
		}
		for (const s of chart.series) {
			if (stacked && s.kind !== "line") continue;
			const v = shown(s, i);
			if (v == null) continue;
			hi = Math.max(hi, v);
			lo = Math.min(lo, v);
		}
	}
	if (percent) hi = Math.max(hi, 1);
	const asPercent = chart.axis.percent;
	let step = niceStep((hi - lo) / 5 || 1);
	let min = chart.axis.min ?? Math.floor(lo / step) * step;
	let max = chart.axis.max ?? Math.ceil(hi / step) * step;
	if (max <= min) max = min + step;
	if (chart.axis.min != null || chart.axis.max != null) step = niceStep((max - min) / 5);
	min = Math.min(min, max - step);

	const ticks: number[] = [];
	for (let t = min; t <= max + step * 1e-6; t += step) ticks.push(Math.round(t / step) * step);
	const tickLabels = ticks.map((t) => formatNumber(t, asPercent));

	// The plot inside the axis labels.
	const valueLabelW = chart.axis.visible ? Math.max(...tickLabels.map((l) => textWidth(l, size))) + size * 0.6 : 0;
	const catLabelW = horizontal && chart.categoryAxisVisible ? Math.min(area.w * 0.35, Math.max(...cats.map((c) => textWidth(c, size))) + size * 0.6) : 0;
	const bottomH = horizontal ? (chart.axis.visible ? size * 1.6 : size * 0.4) : chart.categoryAxisVisible ? size * 1.8 : size * 0.4;
	const plot: Box = horizontal
		? { x: area.x + catLabelW, y: area.y + size * 0.5, w: area.w - catLabelW - size * 0.8, h: area.h - bottomH - size * 0.5 }
		: { x: area.x + valueLabelW, y: area.y + size * 0.5, w: area.w - valueLabelW - size * 0.5, h: area.h - bottomH - size * 0.5 };
	if (plot.w <= 0 || plot.h <= 0) return;

	// Value → position along the value axis.
	const along = (v: number) => (horizontal ? plot.x + ((v - min) / (max - min)) * plot.w : plot.y + plot.h - ((v - min) / (max - min)) * plot.h);
	// Category band: columns left to right; horizontal bars bottom to top, as PowerPoint draws them.
	const band = (horizontal ? plot.h : plot.w) / n;
	const bandStart = (i: number) => (horizontal ? plot.y + plot.h - band * (i + 1) : plot.x + band * i);

	ticks.forEach((t, k) => {
		const p = along(t);
		if (chart.axis.gridlines) {
			out.push(
				horizontal
					? `<line x1="${r1(p)}" y1="${r1(plot.y)}" x2="${r1(p)}" y2="${r1(plot.y + plot.h)}" stroke="${GRID}" stroke-width="${r1(size * 0.06)}"/>`
					: `<line x1="${r1(plot.x)}" y1="${r1(p)}" x2="${r1(plot.x + plot.w)}" y2="${r1(p)}" stroke="${GRID}" stroke-width="${r1(size * 0.06)}"/>`,
			);
		}
		if (chart.axis.visible) {
			out.push(
				horizontal
					? text(p, plot.y + plot.h + size * 0.9, tickLabels[k]!, size, chart.textColor, "middle", font)
					: text(plot.x - size * 0.4, p, tickLabels[k]!, size, chart.textColor, "end", font),
			);
		}
	});
	// The category axis line, at zero.
	const zero = along(Math.max(min, Math.min(max, 0)));
	out.push(
		horizontal
			? `<line x1="${r1(zero)}" y1="${r1(plot.y)}" x2="${r1(zero)}" y2="${r1(plot.y + plot.h)}" stroke="${AXIS}" stroke-width="${r1(size * 0.08)}"/>`
			: `<line x1="${r1(plot.x)}" y1="${r1(zero)}" x2="${r1(plot.x + plot.w)}" y2="${r1(zero)}" stroke="${AXIS}" stroke-width="${r1(size * 0.08)}"/>`,
	);
	if (chart.categoryAxisVisible) {
		cats.forEach((c, i) => {
			const mid = bandStart(i) + band / 2;
			out.push(horizontal ? text(plot.x - size * 0.4, mid, c, size, chart.textColor, "end", font) : text(mid, plot.y + plot.h + size * 0.9, c, size, chart.textColor, "middle", font));
		});
	}

	const valueLabel = (x: number, y: number, v: number, anchor: "start" | "middle" | "end" = "middle") =>
		chart.showValues ? out.push(text(x, y, formatNumber(v, asPercent), size * 0.9, chart.textColor, anchor, font)) : undefined;

	// Areas first (behind), then bars, then lines.
	const areaSeries = lineSeries.filter((s) => s.kind === "area");
	const areaBase = new Array<number>(n).fill(0);
	for (const s of areaSeries) {
		const top: [number, number][] = [];
		const bottom: [number, number][] = [];
		for (let i = 0; i < n; i++) {
			const v = shown(s, i) ?? 0;
			const base = stacked ? areaBase[i]! : 0;
			const x = bandStart(i) + band / 2;
			top.push([x, along(base + v)]);
			bottom.unshift([x, along(base)]);
			if (stacked) areaBase[i] = base + v;
		}
		out.push(`<polygon points="${[...top, ...bottom].map(([x, y]) => `${r1(x)},${r1(y)}`).join(" ")}" fill="${s.color}" fill-opacity="0.85"/>`);
	}

	if (barSeries.length) {
		const slots = stacked ? 1 : barSeries.length;
		// gapWidth 150%: the gap between groups is one and a half bars.
		const bw = band / (slots + 1.5);
		const pos = new Array<number>(n).fill(0);
		const neg = new Array<number>(n).fill(0);
		barSeries.forEach((s, k) => {
			for (let i = 0; i < n; i++) {
				const v = shown(s, i);
				if (v == null) continue;
				let from = 0;
				if (stacked) {
					from = v >= 0 ? pos[i]! : neg[i]!;
					if (v >= 0) pos[i] = from + v;
					else neg[i] = from + v;
				}
				const a = along(from);
				const b = along(from + v);
				const offset = bandStart(i) + bw * 0.75 + (stacked ? 0 : bw * k);
				const color = s.pointColors[i] ?? s.color;
				if (horizontal) {
					out.push(`<rect x="${r1(Math.min(a, b))}" y="${r1(offset)}" width="${r1(Math.abs(b - a))}" height="${r1(bw)}" fill="${color}"/>`);
					valueLabel(stacked ? (a + b) / 2 : b + size * 0.3, offset + bw / 2, s.values[i]!, stacked ? "middle" : "start");
				} else {
					out.push(`<rect x="${r1(offset)}" y="${r1(Math.min(a, b))}" width="${r1(bw)}" height="${r1(Math.abs(b - a))}" fill="${color}"/>`);
					valueLabel(offset + bw / 2, stacked ? (a + b) / 2 : Math.min(a, b) - size * 0.6, s.values[i]!);
				}
			}
		});
	}

	const lineBase = new Array<number>(n).fill(0);
	for (const s of lineSeries.filter((x) => x.kind === "line")) {
		const pts: [number, number, number][] = [];
		for (let i = 0; i < n; i++) {
			const v = shown(s, i);
			if (v == null) continue;
			const base = stacked ? lineBase[i]! : 0;
			if (stacked) lineBase[i] = base + v;
			pts.push([bandStart(i) + band / 2, along(base + v), s.values[i]!]);
		}
		if (pts.length > 1) {
			out.push(`<polyline points="${pts.map(([x, y]) => `${r1(x)},${r1(y)}`).join(" ")}" fill="none" stroke="${s.color}" stroke-width="${r1(size * 0.22)}" stroke-linejoin="round" stroke-linecap="round"/>`);
		}
		for (const [x, y, v] of pts) {
			if (s.markers) out.push(`<circle cx="${r1(x)}" cy="${r1(y)}" r="${r1(size * 0.3)}" fill="${s.color}"/>`);
			valueLabel(x, y - size * 0.8, v);
		}
	}
}

/** The chart as an SVG picture `width` × `height` pixels. */
export function chartToSvg(chart: PptxChart, width: number, height: number, pxPerPt: number, font: string): string {
	const w = Math.max(1, width);
	const h = Math.max(1, height);
	const size = Math.max(8, LABEL_PT * pxPerPt);
	const family = `${font}, Arial, Helvetica, sans-serif`;
	const out: string[] = [];
	const pad = Math.min(w, h) * 0.03;
	let area: Box = { x: pad, y: pad, w: w - pad * 2, h: h - pad * 2 };

	if (chart.title) {
		const ts = Math.max(9, TITLE_PT * pxPerPt);
		out.push(text(w / 2, area.y + ts * 0.7, chart.title, ts, chart.textColor, "middle", family, 600));
		area = { ...area, y: area.y + ts * 1.6, h: area.h - ts * 1.6 };
	}

	const pie = chart.kind === "pie" || chart.kind === "doughnut";
	if (chart.legend) {
		const entries: Legend = pie
			? chart.categories.map((c, i) => ({ label: c, color: chart.series[0]!.pointColors[i] ?? chart.series[0]!.color, line: false }))
			: chart.series.map((s) => ({ label: s.name, color: s.color, line: s.kind === "line" }));
		if (entries.length) area = drawLegend(entries, chart.legend, area, size, chart.textColor, family, out);
	}

	if (pie) drawPie(chart, area, size, family, out);
	else drawCartesian(chart, area, size, family, out);

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r1(w)} ${r1(h)}" width="${r1(w)}" height="${r1(h)}">${out.join("")}</svg>`;
}
