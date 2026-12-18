/**
 * A picture as the CLIP ViT-B/32 picture model's input, the same numbers
 * wherever it runs (workers/ai-image-video/src/clip-input.mjs is the boxes'
 * copy; test/clip-input.test.ts holds the two together): the middle square,
 * shrunk to 224×224 with a triangle filter as wide as the shrink, then
 * CLIP's mean and spread, channel by channel.
 *
 * A browser canvas and ffmpeg each resize their own way, and the 8-bit
 * model turns that into a different vector (median 0.964 between a tab and
 * a box for the same frame, 2026-11-14), so neither is used for this step.
 *
 * No imports: this runs in a browser worker and on a box.
 */

export const CLIP_SIDE = 224;
/** The revision of Xenova/clip-vit-base-patch32 every runner loads (scripts/bake-vision-weights.sh pins the same). */
export const CLIP_WEIGHTS_REVISION = "6b7c523703ae26e39be4b03774966f8571c7f523";
export const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073];
export const CLIP_STD = [0.26862954, 0.26130258, 0.27577711];

/** Which source pixels make one output pixel, and how much of each. */
function axisWeights(from: number, to: number): { starts: Int32Array; lists: Float64Array[] } {
	const scale = from / to;
	const support = Math.max(1, scale);
	const starts = new Int32Array(to);
	const lists: Float64Array[] = [];
	for (let i = 0; i < to; i++) {
		const center = (i + 0.5) * scale;
		const first = Math.max(0, Math.floor(center - support));
		const last = Math.min(from - 1, Math.ceil(center + support) - 1);
		const weights = new Float64Array(last - first + 1);
		let sum = 0;
		for (let s = first; s <= last; s++) {
			const w = Math.max(0, 1 - Math.abs(s + 0.5 - center) / support);
			weights[s - first] = w;
			sum += w;
		}
		for (let k = 0; k < weights.length; k++) weights[k] /= sum;
		starts[i] = first;
		lists.push(weights);
	}
	return { starts, lists };
}

/**
 * `pixels` is `width` × `height`, `channels` bytes a pixel (3 for RGB, 4 for
 * RGBA; the fourth is ignored). Returns 3 × 224 × 224 floats, red plane first.
 */
export function clipInput(pixels: ArrayLike<number>, width: number, height: number, channels: 3 | 4): Float32Array {
	const side = Math.min(width, height);
	const x0 = Math.floor((width - side) / 2);
	const y0 = Math.floor((height - side) / 2);
	const { starts, lists } = axisWeights(side, CLIP_SIDE);
	// Across: each row of the square becomes 224 pixels.
	const mid = new Float64Array(side * CLIP_SIDE * 3);
	for (let y = 0; y < side; y++) {
		const row = ((y0 + y) * width + x0) * channels;
		for (let x = 0; x < CLIP_SIDE; x++) {
			const list = lists[x];
			let r = 0;
			let g = 0;
			let b = 0;
			for (let k = 0; k < list.length; k++) {
				const p = row + (starts[x] + k) * channels;
				r += pixels[p] * list[k];
				g += pixels[p + 1] * list[k];
				b += pixels[p + 2] * list[k];
			}
			const o = (y * CLIP_SIDE + x) * 3;
			mid[o] = r;
			mid[o + 1] = g;
			mid[o + 2] = b;
		}
	}
	// Down, into planes, with the mean and spread.
	const plane = CLIP_SIDE * CLIP_SIDE;
	const out = new Float32Array(3 * plane);
	for (let y = 0; y < CLIP_SIDE; y++) {
		const list = lists[y];
		for (let x = 0; x < CLIP_SIDE; x++) {
			for (let c = 0; c < 3; c++) {
				let v = 0;
				for (let k = 0; k < list.length; k++) v += mid[((starts[y] + k) * CLIP_SIDE + x) * 3 + c] * list[k];
				out[c * plane + y * CLIP_SIDE + x] = (v / 255 - CLIP_MEAN[c]) / CLIP_STD[c];
			}
		}
	}
	return out;
}

/** CLIP reads at most this many ids of a sentence, the start and end ids included. */
export const CLIP_TEXT_MAX = 77;
/** The id that ends a sentence. The text model takes its answer from where this id sits. */
export const CLIP_END_ID = 49407;

/**
 * Put the end id back on a sentence the tokenizer cut. transformers.js cuts
 * a long sentence to 77 ids and drops the end id with the rest; the model
 * then reads its answer from the wrong place, and a box, whose tokenizer
 * keeps the end id (workers/ai-image-video/src/clip-tokenizer.mjs), would embed the
 * same sentence differently. Changes `ids` in place; one sentence a call.
 */
export function endClipIds(ids: { length: number; [index: number]: bigint | number } | null | undefined): void {
	if (!ids || ids.length < CLIP_TEXT_MAX) return;
	const last = ids.length - 1;
	if (Number(ids[last]) === CLIP_END_ID) return;
	ids[last] = typeof ids[last] === "bigint" ? BigInt(CLIP_END_ID) : CLIP_END_ID;
}
