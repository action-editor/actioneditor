/**
 * Reading an H.264 Annex B stream (what `ffmpeg -f h264` writes) one frame at
 * a time, for the desktop app's encoder (desktop-h264.ts). No imports: pure
 * and unit-tested (test/desktop-h264.test.ts).
 *
 * A frame (access unit) starts at the first NAL unit of a new picture: an
 * access unit delimiter, SPS, PPS or SEI that comes before its slices, or a
 * slice whose first_mb_in_slice is 0. FFmpeg's encoders write one slice per
 * picture or several with first_mb_in_slice counting up, and no B-frames are
 * asked for, so frames come out in the order they went in.
 */

/** NAL unit types that open an access unit when they come before its first slice. */
const PREFIX_TYPES = new Set([6, 7, 8, 9, 14, 15]);

/** Where each NAL unit starts (after its start code) and ends, in `data`. */
function nalRanges(data: Uint8Array): Array<{ start: number; end: number }> {
	const starts: Array<{ code: number; at: number }> = [];
	for (let i = 0; i + 2 < data.length; i++) {
		if (data[i] !== 0 || data[i + 1] !== 0) continue;
		if (data[i + 2] === 1) {
			starts.push({ code: i, at: i + 3 });
			i += 2;
		} else if (data[i + 2] === 0 && i + 3 < data.length && data[i + 3] === 1) {
			starts.push({ code: i, at: i + 4 });
			i += 3;
		}
	}
	return starts.map((s, n) => ({ start: s.at, end: n + 1 < starts.length ? starts[n + 1].code : data.length }));
}

function nalType(data: Uint8Array, start: number): number {
	return data[start] & 0x1f;
}

/** A slice (types 1 and 5) whose first_mb_in_slice is 0: its ue(v) is the single bit 1. */
function firstSliceOfPicture(data: Uint8Array, start: number, end: number): boolean {
	return start + 1 < end && (data[start + 1] & 0x80) !== 0;
}

export interface AccessUnit {
	/** The frame's NAL units with their start codes, as FFmpeg wrote them. */
	data: Uint8Array;
	/** It holds an IDR slice: a frame a player can start from. */
	key: boolean;
}

/**
 * Split what has arrived so far into whole frames. The last frame is kept back
 * in `rest` until the next one starts (or `final` says the stream has ended),
 * since more of its slices may still be on the way.
 */
export function splitAccessUnits(data: Uint8Array, final = false): { units: AccessUnit[]; rest: Uint8Array } {
	const nals = nalRanges(data);
	if (nals.length === 0) return { units: [], rest: data };
	// Where each access unit begins, as a byte offset of its first start code.
	const boundaries: number[] = [];
	let sawSlice = false;
	let pendingPrefix: number | null = null;
	for (let n = 0; n < nals.length; n++) {
		const { start, end } = nals[n];
		const codeAt = n === 0 ? 0 : nals[n - 1].end;
		const type = nalType(data, start);
		if (PREFIX_TYPES.has(type)) {
			if (pendingPrefix === null && sawSlice) pendingPrefix = codeAt;
			if (type === 9 && sawSlice) pendingPrefix ??= codeAt;
			continue;
		}
		if (type === 1 || type === 5) {
			if (!sawSlice || firstSliceOfPicture(data, start, end)) {
				boundaries.push(pendingPrefix ?? (boundaries.length === 0 ? 0 : codeAt));
			}
			sawSlice = true;
			pendingPrefix = null;
		}
	}
	if (boundaries.length === 0) return { units: [], rest: data };
	// Anything before the first picture (a lone SPS/PPS) belongs to it.
	boundaries[0] = 0;
	const units: AccessUnit[] = [];
	const lastWhole = final ? boundaries.length : boundaries.length - 1;
	for (let b = 0; b < lastWhole; b++) {
		const from = boundaries[b];
		const to = b + 1 < boundaries.length ? boundaries[b + 1] : data.length;
		const unit = data.subarray(from, to);
		units.push({ data: unit, key: hasIdr(unit) });
	}
	const rest = final ? new Uint8Array(0) : data.subarray(boundaries[lastWhole] ?? data.length);
	return { units, rest };
}

function hasIdr(unit: Uint8Array): boolean {
	return nalRanges(unit).some(({ start }) => nalType(unit, start) === 5);
}

/** The `avc1.PPCCLL` codec string from the first SPS in a frame, or null when it has none. */
export function avcCodecString(unit: Uint8Array): string | null {
	for (const { start, end } of nalRanges(unit)) {
		if (nalType(unit, start) !== 7 || end - start < 4) continue;
		const hex = (v: number) => v.toString(16).padStart(2, "0");
		return `avc1.${hex(unit[start + 1])}${hex(unit[start + 2])}${hex(unit[start + 3])}`;
	}
	return null;
}

/** Join two byte arrays (what was kept back and what just arrived). */
export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.length === 0) return b;
	if (b.length === 0) return a;
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}
