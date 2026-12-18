/**
 * The files in a .zip, read with Node's own inflate: the desktop app unpacks
 * downloads it pinned by checksum (the Real-ESRGAN helper, lib/desktop/comfy/upscale.ts)
 * the same way on every system, since GNU tar on Linux cannot read a zip.
 *
 * Reads the central directory, so entries written with a data descriptor are
 * found too. Stored and deflated entries only, no ZIP64, no encryption: what
 * the release zips we pin use.
 */
import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
	/** Forward slashes, as the zip has it. */
	name: string;
	data: Buffer;
}

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** Entry names that would write outside the folder they are unpacked into. */
export function unsafeZipName(name: string): boolean {
	return name.startsWith("/") || name.includes("\\") || /^[a-z]:/i.test(name) || name.split("/").includes("..");
}

export function readZip(zip: Buffer, want: (name: string) => boolean = () => true): ZipEntry[] {
	// The end record is in the last 64 KiB + 22 bytes (its comment is at most 65535).
	let end = -1;
	for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
		if (zip.readUInt32LE(i) === END) {
			end = i;
			break;
		}
	}
	if (end < 0) throw new Error("not a zip file");
	const count = zip.readUInt16LE(end + 10);
	let at = zip.readUInt32LE(end + 16);
	const entries: ZipEntry[] = [];
	for (let n = 0; n < count; n++) {
		if (zip.readUInt32LE(at) !== CENTRAL) throw new Error("damaged zip directory");
		const method = zip.readUInt16LE(at + 10);
		const packed = zip.readUInt32LE(at + 20);
		const size = zip.readUInt32LE(at + 24);
		const nameLength = zip.readUInt16LE(at + 28);
		const extraLength = zip.readUInt16LE(at + 30);
		const commentLength = zip.readUInt16LE(at + 32);
		const localAt = zip.readUInt32LE(at + 42);
		const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
		at += 46 + nameLength + extraLength + commentLength;
		if (name.endsWith("/") || !want(name)) continue;
		if (unsafeZipName(name)) throw new Error(`unsafe path in zip: ${name}`);
		if (zip.readUInt32LE(localAt) !== LOCAL) throw new Error(`damaged zip entry: ${name}`);
		const start = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
		const raw = zip.subarray(start, start + packed);
		const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : null;
		if (!data) throw new Error(`unsupported zip compression ${method}: ${name}`);
		if (data.length !== size) throw new Error(`zip entry has the wrong size: ${name}`);
		entries.push({ name, data });
	}
	return entries;
}
