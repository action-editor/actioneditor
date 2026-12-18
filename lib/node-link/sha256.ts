/**
 * SHA-256 a piece at a time, for files too large to hold in memory at once
 * (WebCrypto's digest takes the whole input). A blob's name on a node is the
 * SHA-256 of its bytes (protocol.ts, BlobRef), so a tab sending an hour of
 * video to its Space hashes it here, 8 MB at a time. No imports; works in a
 * tab, a worker and Node.
 */

const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
	0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
	private h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
	private w = new Uint32Array(64);
	private block = new Uint8Array(64);
	private filled = 0;
	private bytes = 0;

	update(data: Uint8Array): this {
		let i = 0;
		this.bytes += data.length;
		if (this.filled > 0) {
			const take = Math.min(64 - this.filled, data.length);
			this.block.set(data.subarray(0, take), this.filled);
			this.filled += take;
			i = take;
			if (this.filled < 64) return this;
			this.compress(this.block, 0);
			this.filled = 0;
		}
		for (; i + 64 <= data.length; i += 64) this.compress(data, i);
		if (i < data.length) {
			this.block.set(data.subarray(i), 0);
			this.filled = data.length - i;
		}
		return this;
	}

	/** The digest as lowercase hex. The object is spent afterwards. */
	hex(): string {
		const bits = this.bytes * 8;
		const pad = new Uint8Array(((this.filled < 56 ? 56 : 120) - this.filled) + 8);
		pad[0] = 0x80;
		const view = new DataView(pad.buffer);
		view.setUint32(pad.length - 8, Math.floor(bits / 2 ** 32));
		view.setUint32(pad.length - 4, bits >>> 0);
		this.bytes -= pad.length; // the padding is not part of the message length
		this.update(pad);
		return Array.from(this.h, (v) => v.toString(16).padStart(8, "0")).join("");
	}

	private compress(d: Uint8Array, at: number): void {
		const w = this.w;
		for (let t = 0; t < 16; t++) {
			const o = at + t * 4;
			w[t] = (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3];
		}
		for (let t = 16; t < 64; t++) {
			const a = w[t - 15];
			const b = w[t - 2];
			const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
			const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
			w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
		}
		let [a, b, c, e, f, g, h, dd] = [this.h[0], this.h[1], this.h[2], this.h[4], this.h[5], this.h[6], this.h[7], this.h[3]];
		for (let t = 0; t < 64; t++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + K[t] + w[t]) | 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) | 0;
			h = g;
			g = f;
			f = e;
			e = (dd + t1) | 0;
			dd = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		this.h[0] = (this.h[0] + a) | 0;
		this.h[1] = (this.h[1] + b) | 0;
		this.h[2] = (this.h[2] + c) | 0;
		this.h[3] = (this.h[3] + dd) | 0;
		this.h[4] = (this.h[4] + e) | 0;
		this.h[5] = (this.h[5] + f) | 0;
		this.h[6] = (this.h[6] + g) | 0;
		this.h[7] = (this.h[7] + h) | 0;
	}
}

/** Files up to this size are hashed whole by WebCrypto; larger ones a piece at a time here. */
export const WHOLE_DIGEST_MAX_BYTES = 256 * 1024 * 1024;

/** SHA-256 of a Blob, read `pieceBytes` at a time. */
export async function sha256OfBlob(
	blob: Blob,
	opts: { pieceBytes?: number; onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<string> {
	// Small enough to hold: the built-in digest, many times faster than this one.
	if (blob.size <= WHOLE_DIGEST_MAX_BYTES && typeof crypto !== "undefined" && crypto.subtle) {
		const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
		opts.onProgress?.(blob.size, blob.size);
		return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
	}
	const piece = opts.pieceBytes ?? 8 * 1024 * 1024;
	const hash = new Sha256();
	for (let at = 0; at < blob.size; at += piece) {
		if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Stopped.");
		hash.update(new Uint8Array(await blob.slice(at, at + piece).arrayBuffer()));
		opts.onProgress?.(Math.min(blob.size, at + piece), blob.size);
	}
	return hash.hex();
}
