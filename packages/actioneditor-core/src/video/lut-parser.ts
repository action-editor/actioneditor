/**
 * lut-parser.ts — read 3D LUT files into the bytes {@link ColorGradingEngine}
 * samples.
 *
 * Two callers need this and used to have separate copies: the Inspector's LUT
 * file picker, and the `editor_set_effects` MCP tool, which takes a `.cube` file's
 * text because an agent can't hand over a `Uint8Array`. The copies disagreed on
 * what counted as a valid file, so a look an agent could apply was one the file
 * picker rejected, and vice versa.
 *
 * Two formats are supported. `.cube` (Adobe/Resolve) declares its size in a header
 * and stores 0..1 floats. `.3dl` (Autodesk/Lustre) has no size header and stores
 * integers whose scale has to be inferred, which is why its parser is the messier
 * of the two.
 */

import type { LUTData } from "./color-grading-engine";

/**
 * Largest cube edge accepted.
 *
 * 256³ is already 50MB of bytes; anything past it is a corrupt header rather than
 * a real look, and allocating on the stated size first would be the crash.
 */
const MAX_LUT_SIZE = 256;

/** Scale a 0..1 float to a byte, clamping rather than wrapping. */
function toByte(value: number): number {
	// Looks that push highlights past white do emit values above 1.0. Wrapping
	// those would turn the brightest pixels black.
	return Math.max(0, Math.min(255, Math.round(value * 255)));
}

/**
 * Parse an Adobe `.cube` 3D LUT.
 *
 * @throws if the file has no usable `LUT_3D_SIZE`, is a 1D LUT, or holds fewer
 * entries than its header claims.
 */
export function parseCubeLut(text: string): { data: Uint8Array; size: number } {
	let size = 0;
	const values: number[] = [];

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		// `#` is the comment marker; TITLE and DOMAIN_* are metadata we don't need.
		if (!line || line.startsWith("#")) continue;

		const sizeMatch = /^LUT_3D_SIZE\s+(\d+)/i.exec(line);
		if (sizeMatch) {
			size = Number.parseInt(sizeMatch[1], 10);
			if (!Number.isFinite(size) || size < 2 || size > MAX_LUT_SIZE) {
				throw new Error(
					`The LUT declares an unusable size of ${sizeMatch[1]} (expected 2..${MAX_LUT_SIZE}).`,
				);
			}
			continue;
		}
		if (/^LUT_1D_SIZE/i.test(line)) {
			throw new Error("1D LUTs aren't supported — use a 3D .cube LUT.");
		}
		if (/^(TITLE|DOMAIN_MIN|DOMAIN_MAX)/i.test(line)) continue;

		const parts = line.split(/\s+/);
		if (parts.length < 3) continue;
		const [r, g, b] = parts.map(Number);
		if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
		values.push(r, g, b);
	}

	if (size < 2) {
		throw new Error("The LUT has no usable LUT_3D_SIZE header.");
	}

	const expected = size * size * size * 3;
	if (values.length < expected) {
		throw new Error(
			`The LUT declares size ${size} (${expected} values) but only ${values.length} were found.`,
		);
	}

	const data = new Uint8Array(expected);
	// Any values past `expected` are ignored rather than fatal: a trailing blank
	// region or an appended comment block shouldn't cost the user their look, and
	// the lattice we need is complete either way.
	for (let i = 0; i < expected; i++) data[i] = toByte(values[i]);

	return { data, size };
}

/**
 * Parse an Autodesk `.3dl` 3D LUT.
 *
 * The format carries no size header, so the edge length is derived from the entry
 * count, and the integer scale is inferred from the largest value seen — `.3dl`
 * files in the wild use 10-bit (0..1023), 12-bit (0..4095) or plain 0..255.
 */
export function parse3dlLut(text: string): { data: Uint8Array; size: number } {
	const triples: Array<[number, number, number]> = [];

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;

		const parts = line.split(/\s+/).map(Number);
		// A mesh line — the lattice's input points — usually holds `size` values, so
		// most are dropped here along with any other non-triple line.
		if (parts.length !== 3 || parts.some((v) => !Number.isFinite(v))) continue;

		triples.push([parts[0], parts[1], parts[2]]);
	}

	if (triples.length === 0) {
		throw new Error("No LUT entries were found in the .3dl file.");
	}

	// A size-3 LUT's mesh line holds exactly three values and so is indistinguishable
	// from a data line by shape. Rather than guess per line, decide from the total:
	// the entry count has to be a whole cube, and if it's one too many then the first
	// triple was the mesh line.
	let offset = 0;
	let size = cubeRoot(triples.length);
	if (size === 0) {
		size = cubeRoot(triples.length - 1);
		offset = 1;
	}
	if (size === 0) {
		throw new Error(
			`The .3dl file holds ${triples.length} entries, which is not a whole cube.`,
		);
	}

	const entries = triples.slice(offset);
	// Pick the smallest standard depth that contains the data — .3dl files in the
	// wild are 12-bit, 10-bit or plain 0..255, and the file doesn't say which.
	// Guessing too high darkens the whole image; too low blows it out.
	let maxValue = 0;
	for (const [r, g, b] of entries) maxValue = Math.max(maxValue, r, g, b);
	const scale = maxValue > 1023 ? 4095 : maxValue > 255 ? 1023 : maxValue > 1 ? 255 : 1;

	const data = new Uint8Array(entries.length * 3);
	for (let i = 0; i < entries.length; i++) {
		const [r, g, b] = entries[i];
		data[i * 3] = toByte(r / scale);
		data[i * 3 + 1] = toByte(g / scale);
		data[i * 3 + 2] = toByte(b / scale);
	}

	return { data, size };
}

/** The edge length of a cube with `count` points, or 0 if `count` isn't one. */
function cubeRoot(count: number): number {
	if (count < 8) return 0;
	const size = Math.round(Math.cbrt(count));
	if (size < 2 || size > MAX_LUT_SIZE || size * size * size !== count) return 0;
	return size;
}

/**
 * Parse a LUT without being told which format it is.
 *
 * Used where the format isn't known up front — an MCP caller passing a LUT's text,
 * or a URL whose extension may not match its contents. The `LUT_3D_SIZE` header is
 * a reliable discriminator: only `.cube` has one.
 */
export function parseLutText(text: string, intensity = 1): LUTData {
	const parsed = /^\s*LUT_3D_SIZE/im.test(text) ? parseCubeLut(text) : parse3dlLut(text);
	return { ...parsed, intensity: Math.max(0, Math.min(1, intensity)) };
}
