/**
 * A sampled content fingerprint: the file's size and its first, middle and
 * last megabyte, hashed. Reading three megabytes names a file of any length,
 * so a renamed or moved copy is still recognised and a different file with
 * the same name is not. Exact matches only; it is not a similarity measure.
 *
 * Browser and Node: needs only `Blob.slice` and `crypto.subtle`.
 */

export const FINGERPRINT_SAMPLE_BYTES = 1024 * 1024;

/** Null when the bytes cannot be read or hashed (no permission, no crypto). */
export async function sampledFingerprint(file: Pick<Blob, "size" | "slice">): Promise<string | null> {
	try {
		const subtle = globalThis.crypto?.subtle;
		if (!subtle) return null;
		const size = file.size;
		const sample = FINGERPRINT_SAMPLE_BYTES;
		const mid = Math.max(0, Math.floor(size / 2 - sample / 2));
		const parts = await Promise.all([
			file.slice(0, sample).arrayBuffer(),
			file.slice(mid, mid + sample).arrayBuffer(),
			file.slice(Math.max(0, size - sample), size).arrayBuffer(),
		]);
		const head = new TextEncoder().encode(`${size}:`);
		const all = new Uint8Array(head.length + parts.reduce((n, p) => n + p.byteLength, 0));
		all.set(head, 0);
		let at = head.length;
		for (const part of parts) {
			all.set(new Uint8Array(part), at);
			at += part.byteLength;
		}
		const digest = new Uint8Array(await subtle.digest("SHA-256", all));
		return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
	} catch {
		return null;
	}
}

/** A file's size with its sampled fingerprint, as an upload reports them to the storage ledger. */
export interface SampledFile {
	sizeBytes: number;
	fingerprint: string;
}

/** `sampledFingerprint` with the size it covers. Null when the bytes cannot be read or hashed. */
export async function sampleFile(file: Pick<Blob, "size" | "slice">): Promise<SampledFile | null> {
	const fingerprint = await sampledFingerprint(file);
	return fingerprint && file.size > 0 ? { sizeBytes: file.size, fingerprint } : null;
}

/** `sampleFile` of bytes held in memory, copying only the three samples. */
export function sampleBytes(bytes: ArrayBuffer): Promise<SampledFile | null> {
	const size = bytes.byteLength;
	return sampleFile({
		size,
		slice: (start = 0, end = size) => {
			const from = Math.min(Math.max(0, start), size);
			const to = Math.min(Math.max(from, end), size);
			return new Blob([new Uint8Array(bytes, from, to - from)]);
		},
	});
}
