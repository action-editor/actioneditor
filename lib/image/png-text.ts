/**
 * Text kept inside a PNG file. ComfyUI writes the whole prompt and workflow into every picture it saves
 * (`tEXt` chunks "prompt" and "workflow"), so a picture shared or posted would carry the prompt with it.
 * Our machines now start ComfyUI with --disable-metadata, and the studio Space turns it off too; this
 * takes the text out of a picture that still has it (a machine not yet updated), before it is kept.
 *
 * Only the text chunks go (tEXt, iTXt, zTXt). Every other chunk is copied byte for byte with its own
 * CRC, so the picture is unchanged. Not a PNG, or one that does not read cleanly: returned as it was.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TEXT_CHUNKS = new Set(["tEXt", "iTXt", "zTXt"]);

export function isPng(bytes: Uint8Array): boolean {
	return bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/** The PNG without its text chunks; the same array when it has none or is not a PNG. */
export function stripPngText(bytes: Uint8Array): Uint8Array {
	if (!isPng(bytes)) return bytes;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const keep: [number, number][] = [];
	let dropped = false;
	let at = 8;
	while (at + 12 <= bytes.length) {
		const length = view.getUint32(at);
		const end = at + 12 + length;
		if (end > bytes.length) return bytes;
		const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
		if (TEXT_CHUNKS.has(type)) dropped = true;
		else keep.push([at, end]);
		at = end;
		if (type === "IEND") break;
	}
	if (!dropped) return bytes;
	const size = 8 + keep.reduce((n, [a, b]) => n + (b - a), 0);
	const out = new Uint8Array(size);
	out.set(bytes.subarray(0, 8), 0);
	let o = 8;
	for (const [a, b] of keep) {
		out.set(bytes.subarray(a, b), o);
		o += b - a;
	}
	return out;
}

/** A picture file without the text inside it (stripPngText); any other file as it was. */
export async function fileWithoutPngText(file: File): Promise<File> {
	if (file.type && file.type !== "image/png" && !/\.png$/i.test(file.name)) return file;
	const bytes = new Uint8Array(await file.arrayBuffer());
	const clean = stripPngText(bytes);
	if (clean === bytes) return file;
	return new File([clean as BlobPart], file.name, { type: file.type || "image/png", lastModified: file.lastModified });
}
