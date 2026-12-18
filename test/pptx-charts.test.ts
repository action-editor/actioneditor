/**
 * Stage 5 of the PowerPoint import: charts
 * read as data and drawn as SVG, SmartArt brought in as its drawn shapes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PptxChart } from "../lib/doc-parse/pptx-chart";
import { type PptxFrameItem, type PptxShapeItem, parsePptxScenes } from "../lib/doc-parse/pptx-scene";
import { chartToSvg } from "../lib/template/pptx-chart-svg";
import { pptxScenesToEdit } from "../lib/template/pptx-to-template";
import { pptxChartDeck } from "./fixtures/pptx-deck";

async function scenes() {
	return parsePptxScenes(await pptxChartDeck());
}

function frame(items: { name: string }[], name: string): PptxFrameItem {
	return items.find((i) => i.name === name) as PptxFrameItem;
}

test("a column chart is read as its data: series, categories, colours, title, legend, labels", async () => {
	const deck = await scenes();
	const chart = frame(deck.slides[0]!.items, "Chart 3").chart!;
	assert.ok(chart, "read");
	assert.equal(chart.kind, "column");
	assert.equal(chart.grouping, "clustered");
	assert.equal(chart.title, "Revenue");
	assert.deepEqual(chart.categories, ["Q1", "Q2", "Q3"]);
	assert.deepEqual(chart.series.map((s) => s.name), ["2025", "2026"]);
	assert.deepEqual(chart.series.map((s) => s.values), [[10, 20, 30], [15, null, 35]]);
	// Its own colour, else the theme accent for its index (accent2 is green here).
	assert.deepEqual(chart.series.map((s) => s.color), ["#112233", "#00ff00"]);
	assert.equal(chart.legend, "bottom");
	assert.equal(chart.showValues, true);
	assert.equal(chart.axis.gridlines, true);
	assert.equal(chart.axis.visible, true);
	assert.equal(chart.categoryAxisVisible, true);
	assert.equal(chart.font, "Open Sans", "the theme's body font");
});

test("a pie gets a colour per slice, its own where the deck sets one", async () => {
	const deck = await scenes();
	const chart = frame(deck.slides[0]!.items, "Chart 4").chart!;
	assert.equal(chart.kind, "pie");
	assert.equal(chart.title, null, "the deck deleted the title");
	assert.deepEqual(chart.categories, ["A", "B", "C"]);
	assert.deepEqual(chart.series[0]!.values, [50, 30, 20]);
	assert.deepEqual(chart.series[0]!.pointColors, ["#ff0000", "#445566", "#0000ff"]);
	assert.equal(chart.showPercent, true);
	assert.equal(chart.legend, "right");
});

test("a chart kind the import does not draw is left as before, and reported", async () => {
	const deck = await scenes();
	assert.equal(frame(deck.slides[0]!.items, "Chart 5").chart, null);
	const codes = deck.notes.map((n) => `${n.item}:${n.code}`);
	assert.ok(codes.includes("Chart 5:chart_left_out"));
	assert.ok(!codes.some((c) => c.startsWith("Chart 3:") || c.startsWith("Chart 4:")), "drawn charts need no note");
	assert.ok(!codes.some((c) => c.startsWith("Diagram 6:")), "a drawn SmartArt needs no note");
});

test("SmartArt comes in as its drawn shapes, placed in the diagram's frame and grouped under its name", async () => {
	const deck = await scenes();
	const shapes = deck.slides[0]!.items.filter((i): i is PptxShapeItem => i.kind === "shape");
	assert.deepEqual(shapes.map((s) => s.name), ["Shape 1", "Shape 2"]);
	for (const s of shapes) assert.deepEqual(s.groups, ["Diagram 6"]);
	// The frame sits at 540, 72 pt; the drawing's own space starts at its corner.
	assert.deepEqual([shapes[0]!.transform.x, shapes[0]!.transform.y, shapes[0]!.transform.width, shapes[0]!.transform.height], [540, 72, 120, 80]);
	assert.deepEqual([shapes[1]!.transform.x, shapes[1]!.transform.y], [660, 152]);
	assert.equal(shapes[0]!.text?.paragraphs[0]?.runs[0]?.text, "Plan");
	assert.deepEqual(shapes[0]!.fill, { type: "solid", color: "#ff0000", alpha: 1 });
	assert.equal(deck.slides[0]!.items.some((i) => i.kind === "frame" && i.name === "Diagram 6"), false);
});

test("the template: charts are svg clips in their box, SmartArt shapes are clips of their own", async () => {
	const deck = await scenes();
	const result = await pptxScenesToEdit(deck, { assetUrl: async () => null });
	const items = result.scenes[0]!.items;
	const byName = (n: string) => items.filter((i) => i.name === n);
	assert.equal(byName("Chart 3")[0]?.kind, "svg");
	assert.equal(byName("Chart 4")[0]?.kind, "svg");
	assert.equal(byName("Chart 5").length, 0, "no picture, no data: left out");
	assert.ok(byName("Diagram 6 / Shape 1").length >= 1);
	assert.ok(byName("Diagram 6 / Shape 2").some((i) => i.kind === "text"));

	const clips = (result.edit.timeline as { tracks: { clips: Record<string, any>[] }[] }).tracks.flatMap((t) => t.clips);
	const column = clips.find((c) => c.id === byName("Chart 3")[0]!.clipId)!;
	// 6 in × 4 in at 1920 / 960 pt a pixel scale of 2: 864 × 576.
	assert.equal(column.width, 864);
	assert.equal(column.height, 576);
	const svg = decodeURIComponent(String(column.asset.src).replace(/^data:image\/svg\+xml[^,]*,/, ""));
	assert.match(svg, /Revenue/);
	assert.match(svg, />Q3</);
	assert.match(svg, />2026</);
	assert.equal((svg.match(/<rect[^>]*fill="#112233"/g) ?? []).length, 4, "three 2025 columns and its legend key");
	assert.equal((svg.match(/<rect[^>]*fill="#00ff00"/g) ?? []).length, 3, "two 2026 columns and its legend key");
	assert.match(svg, />30</, "value labels on the 2025 columns");
});

const base = (over: Partial<PptxChart>): PptxChart => ({
	kind: "column",
	grouping: "clustered",
	title: null,
	categories: ["a", "b"],
	series: [{ name: "S", kind: "column", values: [1, 3], color: "#111111", pointColors: [null, null], markers: false }],
	legend: null,
	showValues: false,
	showPercent: false,
	axis: { min: null, max: null, percent: false, visible: true, gridlines: true },
	categoryAxisVisible: true,
	hole: 0,
	textColor: "#333333",
	font: "Open Sans",
	...over,
});

test("drawing: percent stacks run to 100%, lines get markers, doughnuts keep a hole", () => {
	const stacked = chartToSvg(
		base({
			grouping: "percentStacked",
			axis: { min: null, max: null, percent: true, visible: true, gridlines: true },
			series: [
				{ name: "S", kind: "column", values: [1, 3], color: "#111111", pointColors: [null, null], markers: false },
				{ name: "T", kind: "column", values: [1, 1], color: "#222222", pointColors: [null, null], markers: false },
			],
		}),
		800,
		400,
		2,
		"Open Sans",
	);
	assert.match(stacked, />100%</);
	assert.doesNotMatch(stacked, />NaN|undefined/);

	const line = chartToSvg(
		base({ kind: "line", series: [{ name: "L", kind: "line", values: [1, 3], color: "#444444", pointColors: [null, null], markers: true }] }),
		800,
		400,
		2,
		"Open Sans",
	);
	assert.match(line, /<polyline/);
	assert.equal((line.match(/<circle/g) ?? []).length, 2);

	const doughnut = chartToSvg(
		base({ kind: "doughnut", hole: 0.5, series: [{ name: "D", kind: "doughnut", values: [1, 1], color: "#555555", pointColors: ["#aa0000", "#00aa00"], markers: false }] }),
		400,
		400,
		2,
		"Open Sans",
	);
	// Each ring slice has an outer and an inner arc.
	assert.equal((doughnut.match(/<path d="M[^"]*A[^"]*A[^"]*"/g) ?? []).length, 2);

	const bars = chartToSvg(base({ kind: "bar", series: [{ name: "B", kind: "bar", values: [-2, 4], color: "#666666", pointColors: [null, null], markers: false }] }), 800, 400, 2, "Open Sans");
	assert.match(bars, />-2</, "negative values reach below zero");
});
