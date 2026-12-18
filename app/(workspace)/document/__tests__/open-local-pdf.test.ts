import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import {
	pageSizeFromMediaBox,
	underlayRenderScale,
} from "../lib/pdf/open-local-pdf";
import {
	bboxFromMinMax,
	isUnmodifiedPdfShape,
	operatorListToShapeElements,
	PDFJS_OPS,
	readConstructPathMinMax,
} from "../lib/pdf/pdf-shapes";
import {
	isUnmodifiedPdfText,
	multiplyTransform,
	textContentToElements,
} from "../lib/pdf/pdf-text";

describe("textContentToElements", () => {
	it("places text in PDF-point space using ascent, not full em-height", () => {
		const pageW = 612;
		const pageH = 792;
		const fontSize = 24;
		const pdfX = 72;
		const pdfY = 700;
		const ascent = 0.8;
		const viewport = {
			width: pageW,
			height: pageH,
			transform: [1, 0, 0, -1, 0, pageH],
		};
		const itemTransform = [fontSize, 0, 0, fontSize, pdfX, pdfY];
		const elements = textContentToElements(
			{
				items: [
					{
						str: "HelloImport",
						transform: itemTransform,
						width: 120,
						height: fontSize,
						fontName: "g_d0_f1",
					},
				],
				styles: {
					g_d0_f1: {
						ascent,
						descent: -0.2,
						vertical: false,
						fontFamily: "sans-serif",
					},
				},
			},
			viewport,
			"page_1",
		);

		assert.equal(elements.length, 1);
		const el = elements[0];
		assert.ok(el);
		const baselineVy = pageH - pdfY;
		const oldEmTop = baselineVy - fontSize;
		assert.equal(el.x, pdfX);
		assert.ok(
			el.y > oldEmTop + 1,
			`ascent placement (${el.y}) should sit below full-em top (${oldEmTop})`,
		);
		assert.ok(Math.abs(el.y - (baselineVy - fontSize * ascent)) < 0.01);
		assert.ok(el.x >= 0 && el.y >= 0);
		assert.ok(el.x + el.width <= pageW);
		assert.ok(el.y + el.height <= pageH);
		assert.equal(el.source, "pdf-text");
		assert.equal(el.fontSize, fontSize);
		assert.ok(isUnmodifiedPdfText(el));
	});

	it("skips blank runs and caps item count", () => {
		const viewport = {
			width: 200,
			height: 200,
			transform: [1, 0, 0, -1, 0, 200],
		};
		const elements = textContentToElements(
			{
				items: [
					{ str: "   ", transform: [12, 0, 0, 12, 10, 100] },
					{ str: "Keep", transform: [12, 0, 0, 12, 10, 80], width: 30 },
				],
			},
			viewport,
			"page_1",
		);
		assert.equal(elements.length, 1);
		assert.equal(elements[0]?.text, "Keep");
	});
});

describe("multiplyTransform", () => {
	it("matches pdf.js scale-1 viewport × font matrix translation", () => {
		const viewport = [1, 0, 0, -1, 0, 792];
		const item = [24, 0, 0, 24, 72, 700];
		const tx = multiplyTransform(viewport, item);
		assert.equal(tx[4], 72);
		assert.equal(tx[5], 92);
		assert.equal(Math.hypot(tx[2], tx[3]), 24);
	});
});

describe("pageSizeFromMediaBox", () => {
	it("stores custom size in PDF points, not a 1.5× raster", () => {
		const size = pageSizeFromMediaBox(612, 792);
		assert.equal(size.kind, "custom");
		if (size.kind !== "custom") return;
		assert.equal(size.widthPt, 612);
		assert.equal(size.heightPt, 792);
		assert.equal(size.unit, "pt");
	});
});

describe("underlayRenderScale", () => {
	it("keeps Chrome hairlines by rasterizing at least 3×", () => {
		assert.equal(underlayRenderScale(1), 3);
		assert.equal(underlayRenderScale(2), 4);
		assert.equal(underlayRenderScale(3), 4);
	});
});

describe("pdf.js fixture round-trip", () => {
	it("extracts HelloImport inside a Letter MediaBox", async () => {
		const pdf = await PDFDocument.create();
		const page = pdf.addPage([612, 792]);
		const font = await pdf.embedFont(StandardFonts.Helvetica);
		page.drawText("HelloImport", { x: 72, y: 700, size: 24, font });
		const bytes = await pdf.save();

		const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
		const doc = await pdfjs.getDocument({
			data: new Uint8Array(bytes),
			useWorkerFetch: false,
			disableFontFace: true,
		}).promise;
		const pdfPage = await doc.getPage(1);
		const viewport = pdfPage.getViewport({ scale: 1 });
		assert.equal(Math.round(viewport.width), 612);
		assert.equal(Math.round(viewport.height), 792);
		assert.notEqual(Math.round(viewport.width), Math.round(612 * 1.5));

		const content = await pdfPage.getTextContent();
		const elements = textContentToElements(
			content,
			{
				width: viewport.width,
				height: viewport.height,
				transform: viewport.transform,
			},
			"page_1",
		);
		const hit = elements.find((el) => el.text.includes("HelloImport"));
		assert.ok(
			hit,
			`expected HelloImport in ${elements.map((e) => e.text).join("|")}`,
		);
		assert.ok(hit.x >= 0 && hit.y >= 0);
		assert.ok(hit.x + hit.width <= viewport.width + 1);
		assert.ok(hit.y + hit.height <= viewport.height + 1);
		assert.equal(hit.source, "pdf-text");
		const baselineVy = viewport.convertToViewportPoint(72, 700)[1] ?? 0;
		assert.ok(
			hit.y > baselineVy - hit.fontSize - 0.5,
			"y should not be viewportY minus full em-height",
		);
	});

	it("extracts a widget-sized rectangle from getOperatorList", async () => {
		const pdf = await PDFDocument.create();
		const page = pdf.addPage([612, 792]);
		page.drawRectangle({
			x: 104,
			y: 685,
			width: 89,
			height: 34,
			borderColor: rgb(0, 0.35, 0.61),
			borderWidth: 1,
		});
		const bytes = await pdf.save();

		const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
		const doc = await pdfjs.getDocument({
			data: new Uint8Array(bytes),
			useWorkerFetch: false,
			disableFontFace: true,
		}).promise;
		const pdfPage = await doc.getPage(1);
		const viewport = pdfPage.getViewport({ scale: 1 });
		const opList = await pdfPage.getOperatorList();
		const shapes = operatorListToShapeElements(
			opList,
			{
				width: viewport.width,
				height: viewport.height,
				transform: viewport.transform,
			},
			"page_1",
		);
		assert.ok(
			shapes.length >= 1,
			`expected a button-sized rect, got ${shapes.length}`,
		);
		const hit = shapes.find(
			(el) =>
				Math.abs(el.x - 104) < 4 &&
				Math.abs(el.width - 89) < 4 &&
				Math.abs(el.height - 34) < 4,
		);
		assert.ok(hit, `rects: ${shapes.map((s) => `${s.x},${s.y},${s.width}x${s.height}`).join(" | ")}`);
		assert.equal(hit.source, "pdf-shape");
	});
});

describe("operatorListToShapeElements", () => {
	const ops = PDFJS_OPS;
	const letter = {
		width: 612,
		height: 792,
		transform: [1, 0, 0, -1, 0, 792],
	};

	it("reads pdf.js 6 constructPath minMax from the last length-4 array", () => {
		const minMax = readConstructPathMinMax([
			22,
			new Float32Array([1, 2, 3]),
			new Float32Array([42.5, 864.5, 161.5, 909.5]),
		]);
		assert.deepEqual(minMax, [42.5, 864.5, 161.5, 909.5]);
	});

	it("maps a Chrome Print button through page CTM + viewport", () => {
		const elements = operatorListToShapeElements(
			{
				fnArray: [
					ops.transform,
					ops.save,
					ops.transform,
					ops.setFillRGBColor,
					ops.constructPath,
					ops.setStrokeRGBColor,
					ops.constructPath,
					ops.restore,
				],
				argsArray: [
					[0.24, 0, 0, -0.24, 0, 792],
					null,
					[3.125, 0, 0, 3.125, 300, -2400],
					["#ffffff"],
					[
						ops.fill,
						new Float32Array(),
						new Float32Array([42.5, 864.5, 161.5, 909.5]),
					],
					["#00599c"],
					[
						ops.stroke,
						new Float32Array(),
						new Float32Array([42.5, 864.5, 161.5, 909.5]),
					],
					null,
				],
			},
			letter,
			"page_1",
		);

		assert.equal(elements.length, 1);
		const el = elements[0];
		assert.ok(el);
		assert.equal(el.source, "pdf-shape");
		assert.equal(el.shape, "rect");
		assert.equal(el.fill, "#ffffff");
		assert.equal(el.stroke, "#00599c");
		assert.ok(Math.abs(el.x - 103.875) < 0.5);
		assert.ok(Math.abs(el.y - 72.375) < 0.5);
		assert.ok(Math.abs(el.width - 89.25) < 0.5);
		assert.ok(Math.abs(el.height - 33.75) < 0.5);
		assert.ok(isUnmodifiedPdfShape(el));
	});

	it("skips page-sized clips and hairlines", () => {
		const identityCtm = letter.transform;
		const pageBox = bboxFromMinMax(identityCtm, [0, 0, 612, 792]);
		assert.ok(pageBox.width > 600);
		assert.ok(pageBox.height > 780);

		const elements = operatorListToShapeElements(
			{
				fnArray: [ops.constructPath, ops.constructPath],
				argsArray: [
					[ops.fill, new Float32Array(), new Float32Array([0, 0, 612, 792])],
					[ops.stroke, new Float32Array(), new Float32Array([10, 10, 12, 10.5])],
				],
			},
			letter,
			"page_1",
		);
		assert.equal(elements.length, 0);
	});
});
