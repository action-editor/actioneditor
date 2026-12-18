/**
 * The collage of stills (lib/ai-content/collage-compose.ts) has two engines:
 * sharp on Node, WebAssembly (Photon) on Cloudflare Workers. This draws the
 * same stills with both, under Node, and checks they give the same picture:
 * a JPEG of the same size, the same layout, and pixels that differ only as
 * two resamplers and two JPEG encoders do.
 */
import assert from "node:assert/strict";
import sharp from "sharp";
import {
	COLLAGE_FILL,
	COLLAGE_GUTTER,
	type CollageEngine,
	collageLayout,
	composeCollageJpeg,
	containInCell,
} from "../lib/ai-content/collage-compose";
import type { AiContentTileLayout } from "../lib/ai-content/stills";

type Rgb = [number, number, number];

async function solid(
	width: number,
	height: number,
	color: Rgb,
	format: "jpeg" | "png" | "webp",
	alpha?: number,
): Promise<Uint8Array> {
	const base = sharp({
		create: {
			width,
			height,
			channels: alpha === undefined ? 3 : 4,
			background: { r: color[0], g: color[1], b: color[2], alpha: alpha ?? 1 },
		},
	});
	const out =
		format === "jpeg"
			? await base.jpeg({ quality: 95 }).toBuffer()
			: format === "png"
				? await base.png().toBuffer()
				: await base.webp({ lossless: true }).toBuffer();
	return new Uint8Array(out);
}

/** A picture with detail in it (a diagonal gradient), so resampling is really compared. */
async function gradient(width: number, height: number): Promise<Uint8Array> {
	const raw = Buffer.alloc(width * height * 3);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const p = (y * width + x) * 3;
			raw[p] = Math.round((255 * x) / (width - 1));
			raw[p + 1] = Math.round((255 * y) / (height - 1));
			raw[p + 2] = 128;
		}
	}
	return new Uint8Array(await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer());
}

interface Decoded {
	width: number;
	height: number;
	format: string | undefined;
	at(x: number, y: number): Rgb;
	data: Buffer;
}

async function decode(jpeg: Uint8Array): Promise<Decoded> {
	assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG magic bytes");
	const meta = await sharp(jpeg).metadata();
	const { data, info } = await sharp(jpeg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
	assert.equal(info.channels, 3);
	return {
		width: info.width,
		height: info.height,
		format: meta.format,
		data,
		at: (x, y) => {
			const p = (y * info.width + x) * 3;
			return [data[p], data[p + 1], data[p + 2]];
		},
	};
}

function near(actual: Rgb, expected: Rgb, tolerance: number, what: string) {
	for (let c = 0; c < 3; c++) {
		assert.ok(
			Math.abs(actual[c] - expected[c]) <= tolerance,
			`${what}: got ${actual.join(",")}, expected about ${expected.join(",")}`,
		);
	}
}

const GREY: Rgb = [COLLAGE_FILL.r, COLLAGE_FILL.g, COLLAGE_FILL.b];

async function both(stills: Uint8Array[], tileLayout: AiContentTileLayout, size: number) {
	const out = {} as Record<CollageEngine, Decoded>;
	for (const engine of ["sharp", "wasm"] as const) {
		out[engine] = await decode(await composeCollageJpeg(stills, tileLayout, size, engine));
		assert.equal(out[engine].format, "jpeg", `${engine}: format`);
		assert.equal(out[engine].width, size, `${engine}: width`);
		assert.equal(out[engine].height, size, `${engine}: height`);
	}
	return out;
}

/**
 * How far two collages of the same stills are apart: the mean difference per
 * channel value, and the share of values more than 10 apart, over the whole
 * picture and away from the stills' edges. sharp writes each fitted still as a
 * JPEG before it is placed, which leaves ringing along a hard edge that the
 * other engine does not have; the layout is checked by the edges being in the
 * same place, which "away from the edges" being clean shows.
 */
function difference(
	a: Decoded,
	b: Decoded,
	sources: Array<[number, number]>,
	tileLayout: AiContentTileLayout,
): { mean: number; overTen: number; overTenInside: number } {
	assert.equal(a.data.length, b.data.length);
	const layout = collageLayout(sources.length, tileLayout, a.width);
	const BAND = 4;
	const nearEdge = new Uint8Array(a.width * a.height);
	sources.forEach(([w, h], i) => {
		const fit = containInCell(w, h, layout.cellW, layout.cellH);
		const left = layout.cells[i].left + fit.left;
		const top = layout.cells[i].top + fit.top;
		const right = left + fit.width;
		const bottom = top + fit.height;
		for (let y = Math.max(0, top - BAND); y < Math.min(a.height, bottom + BAND); y++) {
			for (let x = Math.max(0, left - BAND); x < Math.min(a.width, right + BAND); x++) {
				const inside = x >= left + BAND && x < right - BAND && y >= top + BAND && y < bottom - BAND;
				if (!inside) nearEdge[y * a.width + x] = 1;
			}
		}
	});
	let sum = 0;
	let overTen = 0;
	let overTenInside = 0;
	let inside = 0;
	for (let i = 0; i < a.data.length; i++) {
		const d = Math.abs(a.data[i] - b.data[i]);
		sum += d;
		const edge = nearEdge[Math.floor(i / 3)] === 1;
		if (!edge) inside++;
		if (d > 10) {
			overTen++;
			if (!edge) overTenInside++;
		}
	}
	return { mean: sum / a.data.length, overTen: overTen / a.data.length, overTenInside: overTenInside / inside };
}

function assertSamePicture(diff: ReturnType<typeof difference>) {
	assert.ok(diff.mean < 1.5, `mean difference ${diff.mean.toFixed(3)} per channel value`);
	assert.ok(diff.overTen < 0.03, `${(diff.overTen * 100).toFixed(2)}% of values differ by more than 10`);
	assert.ok(
		diff.overTenInside < 0.001,
		`${(diff.overTenInside * 100).toFixed(3)}% of values away from the stills' edges differ by more than 10`,
	);
}

async function main() {
	// ── Layout arithmetic ────────────────────────────────────────────────
	{
		const layout = collageLayout(4, "grid2x2", 1024);
		assert.equal(layout.cellW, 500);
		assert.equal(layout.cellH, 500);
		assert.deepEqual(layout.cells, [
			{ left: 8, top: 8 },
			{ left: 516, top: 8 },
			{ left: 8, top: 516 },
			{ left: 516, top: 516 },
		]);
		assert.deepEqual(containInCell(800, 400, 500, 500), { width: 500, height: 250, left: 0, top: 125 });
		assert.deepEqual(containInCell(300, 600, 500, 500), { width: 250, height: 500, left: 125, top: 0 });
		// A picture smaller than its cell is enlarged to fit, as sharp's "contain" does.
		assert.deepEqual(containInCell(10, 10, 500, 300), { width: 300, height: 300, left: 100, top: 0 });
	}

	// ── Four stills, one of each format, in a 2x2 grid ───────────────────
	{
		const RED: Rgb = [220, 30, 30];
		const BLUE: Rgb = [30, 60, 220];
		const GREEN: Rgb = [30, 200, 60];
		const stills = [
			await solid(800, 400, RED, "jpeg"), // wide: bars above and below
			await solid(300, 600, BLUE, "png"), // tall: bars left and right
			await solid(500, 500, GREEN, "webp"), // square: fills its cell
			await gradient(640, 360),
		];
		const out = await both(stills, "grid2x2", 1024);
		for (const engine of ["sharp", "wasm"] as const) {
			const img = out[engine];
			// Gutters and the outer border are the fill.
			near(img.at(3, 3), GREY, 3, `${engine}: corner`);
			near(img.at(512, 300), GREY, 3, `${engine}: gutter between columns`);
			near(img.at(300, 512), GREY, 3, `${engine}: gutter between rows`);
			// Cell 1 (8..508): the wide still is 500x250, centred: rows 133..383.
			near(img.at(258, 258), RED, 6, `${engine}: wide still, centre`);
			near(img.at(258, 60), GREY, 3, `${engine}: wide still, bar above`);
			near(img.at(258, 450), GREY, 3, `${engine}: wide still, bar below`);
			near(img.at(20, 258), RED, 6, `${engine}: wide still reaches the cell's left side`);
			// Cell 2 (516..1016): the tall still is 250x500, centred: columns 641..891.
			near(img.at(766, 258), BLUE, 6, `${engine}: tall still, centre`);
			near(img.at(560, 258), GREY, 3, `${engine}: tall still, bar left`);
			near(img.at(980, 258), GREY, 3, `${engine}: tall still, bar right`);
			near(img.at(766, 20), BLUE, 6, `${engine}: tall still reaches the cell's top`);
			// Cell 3: the square still fills it.
			near(img.at(20, 528), GREEN, 6, `${engine}: square still, near its corner`);
			near(img.at(496, 1004), GREEN, 6, `${engine}: square still, far corner`);
		}
		assertSamePicture(
			difference(
				out.sharp,
				out.wasm,
				[
					[800, 400],
					[300, 600],
					[500, 500],
					[640, 360],
				],
				"grid2x2",
			),
		);
	}

	// ── Two stills side by side, another size ────────────────────────────
	{
		const stills = [await gradient(400, 700), await gradient(900, 300)];
		const out = await both(stills, "side_by_side", 768);
		const layout = collageLayout(2, "side_by_side", 768);
		assert.equal(layout.cellW, 372);
		assert.equal(layout.cellH, 768 - 2 * COLLAGE_GUTTER);
		assertSamePicture(
			difference(
				out.sharp,
				out.wasm,
				[
					[400, 700],
					[900, 300],
				],
				"side_by_side",
			),
		);
	}

	// ── A still with transparency: both engines write the same thing ─────
	{
		const stills = [await solid(400, 400, [200, 100, 50], "png", 0.5), await solid(400, 400, [200, 100, 50], "png", 0)];
		const out = await both(stills, "side_by_side", 512);
		const layout = collageLayout(2, "side_by_side", 512);
		for (let i = 0; i < 2; i++) {
			const x = layout.cells[i].left + Math.floor(layout.cellW / 2);
			const y = layout.cells[i].top + Math.floor(layout.cellH / 2);
			near(out.wasm.at(x, y), out.sharp.at(x, y), 6, `transparent still ${i + 1}: same as sharp`);
		}
		assertSamePicture(
			difference(
				out.sharp,
				out.wasm,
				[
					[400, 400],
					[400, 400],
				],
				"side_by_side",
			),
		);
	}

	// ── What cannot be read fails with a message, in both ────────────────
	for (const engine of ["sharp", "wasm"] as const) {
		await assert.rejects(
			composeCollageJpeg([new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])], "grid2x2", 256, engine),
			`${engine}: bytes that are no picture`,
		);
		await assert.rejects(composeCollageJpeg([], "grid2x2", 256, engine), /No stills to collage/);
	}

	console.log("collage-compose: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
