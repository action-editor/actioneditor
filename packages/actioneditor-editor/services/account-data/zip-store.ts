/**
 * A zip made of Blobs, for the Account Data file (file-format.ts).
 *
 * The writer stores each file as it is (no compression): the zip is a Blob of
 * small headers between the stored Blobs themselves, so a library with its
 * videos never sits in memory. The one pass over the bytes is the CRC-32 every
 * zip entry carries, read in chunks. Zip64 records are added only when an
 * entry, an offset or the entry count passes what a plain zip can say (4 GB,
 * 65,535 entries).
 *
 * The reader takes the zips this writer makes, and also a zip someone made
 * again from the unzipped folder (deflated entries, a folder prefix): it lists
 * the entries from the central directory and hands each one back as a Blob.
 *
 * Pure: Blob, DataView, TextEncoder/TextDecoder and DecompressionStream only,
 * so the unit test runs it in Node.
 */

export class ZipError extends Error {}

export interface ZipInput {
	name: string;
	data: Blob;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const UTF8_FLAG = 0x0800;
const CRC_CHUNK = 4 * 1024 * 1024;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crcUpdate(crc: number, bytes: Uint8Array): number {
	let c = crc;
	for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
	return c;
}

/** CRC-32 of a Blob, read a chunk at a time. `onBytes` hears each chunk's size. */
export async function crc32(blob: Blob, onBytes?: (n: number) => void): Promise<number> {
	let c = 0xffffffff;
	for (let at = 0; at < blob.size; at += CRC_CHUNK) {
		const part = new Uint8Array(await blob.slice(at, at + CRC_CHUNK).arrayBuffer());
		c = crcUpdate(c, part);
		onBytes?.(part.length);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function dosTime(date: Date): { time: number; date: number } {
	const year = Math.max(1980, Math.min(2107, date.getFullYear()));
	return {
		time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
		date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
	};
}

function setU64(view: DataView, at: number, value: number): void {
	view.setUint32(at, value % 2 ** 32, true);
	view.setUint32(at + 4, Math.floor(value / 2 ** 32), true);
}

function getU64(view: DataView, at: number): number {
	const value = view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
	if (!Number.isSafeInteger(value)) throw new ZipError("the zip is too large to read");
	return value;
}

/**
 * A zip of `files`, each stored as it is, in the order given. `onProgress`
 * hears bytes read for the checksums out of the total.
 */
export async function writeZip(
	files: ZipInput[],
	opts: { modified?: Date; onProgress?: (done: number, total: number) => void } = {},
): Promise<Blob> {
	const encoder = new TextEncoder();
	const { time, date } = dosTime(opts.modified ?? new Date());
	const total = files.reduce((n, f) => n + f.data.size, 0);
	let done = 0;
	const parts: BlobPart[] = [];
	const central: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;

	for (const file of files) {
		const name = encoder.encode(file.name);
		const size = file.data.size;
		const crc = await crc32(file.data, (n) => {
			done += n;
			opts.onProgress?.(done, total);
		});
		const big = size >= MAX32;
		const farOffset = offset >= MAX32;

		// Local header: a zip64 extra only when the size does not fit.
		const localExtra = big ? 20 : 0;
		const local = new Uint8Array(30 + name.length + localExtra);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, SIG_LOCAL, true);
		lv.setUint16(4, big ? 45 : 20, true);
		lv.setUint16(6, UTF8_FLAG, true);
		lv.setUint16(8, 0, true);
		lv.setUint16(10, time, true);
		lv.setUint16(12, date, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, big ? MAX32 : size, true);
		lv.setUint32(22, big ? MAX32 : size, true);
		lv.setUint16(26, name.length, true);
		lv.setUint16(28, localExtra, true);
		local.set(name, 30);
		if (big) {
			lv.setUint16(30 + name.length, 0x0001, true);
			lv.setUint16(32 + name.length, 16, true);
			setU64(lv, 34 + name.length, size);
			setU64(lv, 42 + name.length, size);
		}

		// Central entry: the zip64 extra holds, in this order, whichever of size, size and offset do not fit.
		const extraFields = (big ? 2 : 0) + (farOffset ? 1 : 0);
		const centralExtra = extraFields ? 4 + extraFields * 8 : 0;
		const entry = new Uint8Array(46 + name.length + centralExtra);
		const cv = new DataView(entry.buffer);
		cv.setUint32(0, SIG_CENTRAL, true);
		cv.setUint16(4, (3 << 8) | 45, true);
		cv.setUint16(6, extraFields ? 45 : 20, true);
		cv.setUint16(8, UTF8_FLAG, true);
		cv.setUint16(10, 0, true);
		cv.setUint16(12, time, true);
		cv.setUint16(14, date, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, big ? MAX32 : size, true);
		cv.setUint32(24, big ? MAX32 : size, true);
		cv.setUint16(28, name.length, true);
		cv.setUint16(30, centralExtra, true);
		cv.setUint16(32, 0, true);
		cv.setUint16(34, 0, true);
		cv.setUint16(36, 0, true);
		// Unix permissions rw-r--r-- for unzip tools that read them.
		cv.setUint32(38, (0o100644 << 16) >>> 0, true);
		cv.setUint32(42, farOffset ? MAX32 : offset, true);
		entry.set(name, 46);
		if (extraFields) {
			let at = 46 + name.length;
			cv.setUint16(at, 0x0001, true);
			cv.setUint16(at + 2, extraFields * 8, true);
			at += 4;
			if (big) {
				setU64(cv, at, size);
				setU64(cv, at + 8, size);
				at += 16;
			}
			if (farOffset) setU64(cv, at, offset);
		}

		parts.push(local, file.data);
		central.push(entry);
		offset += local.length + size;
	}

	const centralStart = offset;
	const centralSize = central.reduce((n, e) => n + e.length, 0);
	parts.push(...central);
	const count = files.length;
	const needs64 = count >= MAX16 || centralStart >= MAX32 || centralSize >= MAX32;
	if (needs64) {
		const record = new Uint8Array(56 + 20);
		const rv = new DataView(record.buffer);
		rv.setUint32(0, SIG_END64, true);
		setU64(rv, 4, 44);
		rv.setUint16(12, (3 << 8) | 45, true);
		rv.setUint16(14, 45, true);
		rv.setUint32(16, 0, true);
		rv.setUint32(20, 0, true);
		setU64(rv, 24, count);
		setU64(rv, 32, count);
		setU64(rv, 40, centralSize);
		setU64(rv, 48, centralStart);
		rv.setUint32(56, SIG_LOCATOR64, true);
		rv.setUint32(60, 0, true);
		setU64(rv, 64, centralStart + centralSize);
		rv.setUint32(72, 1, true);
		parts.push(record);
	}
	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, SIG_END, true);
	ev.setUint16(8, needs64 ? MAX16 : count, true);
	ev.setUint16(10, needs64 ? MAX16 : count, true);
	ev.setUint32(12, needs64 ? MAX32 : centralSize, true);
	ev.setUint32(16, needs64 ? MAX32 : centralStart, true);
	parts.push(end);
	return new Blob(parts, { type: "application/zip" });
}

export interface ZipEntry {
	name: string;
	method: number;
	size: number;
	compressedSize: number;
	localOffset: number;
}

export interface ZipReader {
	entries: Map<string, ZipEntry>;
	/** The entry's bytes, inflated when it was deflated. */
	read(entry: ZipEntry, type?: string): Promise<Blob>;
}

async function bytesAt(file: Blob, start: number, end: number): Promise<DataView> {
	return new DataView(await file.slice(start, end).arrayBuffer());
}

export function looksLikeZip(head: Uint8Array): boolean {
	return head.length >= 4 && new DataView(head.buffer, head.byteOffset, 4).getUint32(0, true) === SIG_LOCAL;
}

/** The entries of a zip, from its central directory. */
export async function openZip(file: Blob): Promise<ZipReader> {
	const tailStart = Math.max(0, file.size - (22 + 65535));
	const tail = await bytesAt(file, tailStart, file.size);
	let endAt = -1;
	for (let i = tail.byteLength - 22; i >= 0; i--) {
		if (tail.getUint32(i, true) === SIG_END) {
			endAt = i;
			break;
		}
	}
	if (endAt < 0) throw new ZipError("not a zip, or the zip is cut short");
	let count = tail.getUint16(endAt + 10, true);
	let centralSize = tail.getUint32(endAt + 12, true);
	let centralStart = tail.getUint32(endAt + 16, true);
	if (count === MAX16 || centralSize === MAX32 || centralStart === MAX32) {
		const locatorAt = endAt - 20;
		if (locatorAt < 0 || tail.getUint32(locatorAt, true) !== SIG_LOCATOR64) throw new ZipError("the zip's index cannot be found");
		const recordAt = getU64(tail, locatorAt + 8);
		const record = await bytesAt(file, recordAt, recordAt + 56);
		if (record.getUint32(0, true) !== SIG_END64) throw new ZipError("the zip's index cannot be found");
		count = getU64(record, 32);
		centralSize = getU64(record, 40);
		centralStart = getU64(record, 48);
	}
	if (centralStart + centralSize > file.size) throw new ZipError("the zip is cut short");

	const dir = await bytesAt(file, centralStart, centralStart + centralSize);
	const decoder = new TextDecoder();
	const entries = new Map<string, ZipEntry>();
	let at = 0;
	for (let n = 0; n < count; n++) {
		if (at + 46 > dir.byteLength || dir.getUint32(at, true) !== SIG_CENTRAL) throw new ZipError("the zip's index is damaged");
		const method = dir.getUint16(at + 10, true);
		let compressedSize = dir.getUint32(at + 20, true);
		let size = dir.getUint32(at + 24, true);
		const nameLength = dir.getUint16(at + 28, true);
		const extraLength = dir.getUint16(at + 30, true);
		const commentLength = dir.getUint16(at + 32, true);
		let localOffset = dir.getUint32(at + 42, true);
		const name = decoder.decode(new Uint8Array(dir.buffer, dir.byteOffset + at + 46, nameLength));
		let x = at + 46 + nameLength;
		const extraEnd = x + extraLength;
		while (x + 4 <= extraEnd) {
			const id = dir.getUint16(x, true);
			const len = dir.getUint16(x + 2, true);
			if (id === 0x0001) {
				let f = x + 4;
				if (size === MAX32) {
					size = getU64(dir, f);
					f += 8;
				}
				if (compressedSize === MAX32) {
					compressedSize = getU64(dir, f);
					f += 8;
				}
				if (localOffset === MAX32) localOffset = getU64(dir, f);
			}
			x += 4 + len;
		}
		entries.set(name, { name, method, size, compressedSize, localOffset });
		at = extraEnd + commentLength;
	}

	const read = async (entry: ZipEntry, type = ""): Promise<Blob> => {
		const head = await bytesAt(file, entry.localOffset, entry.localOffset + 30);
		if (head.byteLength < 30 || head.getUint32(0, true) !== SIG_LOCAL) throw new ZipError(`${entry.name} is damaged in the zip`);
		const start = entry.localOffset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
		const raw = file.slice(start, start + entry.compressedSize, type);
		if (entry.method === 0) return raw;
		if (entry.method === 8 && typeof DecompressionStream !== "undefined") {
			const stream = raw.stream().pipeThrough(new DecompressionStream("deflate-raw"));
			const inflated = await new Response(stream).blob();
			return type ? new Blob([inflated], { type }) : inflated;
		}
		throw new ZipError(`${entry.name} is packed in a way this editor cannot read`);
	};
	return { entries, read };
}
