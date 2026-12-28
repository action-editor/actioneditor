/**
 * A media file read to its last byte, or not at all.
 *
 * A browser can end a response's body early with no error. The part that came
 * still decodes, so its transcript stops part-way and is saved as finished
 * (2026-12-27, live: 115 s of a 174 s recording, "3/3 chunks done"). The size
 * the server declared is what tells the two apart.
 */

const TRIES = 3;

/**
 * Whether bytes are missing. A site that compresses in transit declares the
 * compressed size, and another site's `content-encoding` cannot be read: for
 * media the two sizes differ by a few hundredths of a percent, so a difference
 * that small is not taken for a cut.
 */
export function isShortRead(loadedBytes: number, declaredBytes: number | null): boolean {
	if (declaredBytes == null || !Number.isFinite(declaredBytes) || declaredBytes <= 0) return false;
	return declaredBytes - loadedBytes > Math.max(64, declaredBytes * 0.001);
}

export class ShortDownloadError extends Error {
	constructor(loadedBytes: number, declaredBytes: number) {
		const mb = (n: number) => (n / 1_000_000).toFixed(1);
		super(
			`Only ${mb(loadedBytes)} of ${mb(declaredBytes)} MB of the file arrived, so it was not transcribed. Check your connection and try again.`,
		);
		this.name = "ShortDownloadError";
	}
}

/** Throws when `loadedBytes` falls short of what the server declared. */
export function assertWhole(loadedBytes: number, declaredBytes: number | null): void {
	if (isShortRead(loadedBytes, declaredBytes)) throw new ShortDownloadError(loadedBytes, declaredBytes as number);
}

/**
 * Runs `read` until the file arrives whole, three times at most. Tries after
 * the first go past the browser's cache, which may hold the cut copy. Any other
 * failure, a Stop included, ends it at once.
 */
export async function readWhole<T>(read: (init: { cache?: RequestCache }) => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await read(attempt === 1 ? {} : { cache: "reload" });
		} catch (err) {
			if (!(err instanceof ShortDownloadError) || attempt >= TRIES) throw err;
			console.warn(`[Transcribe] ${err.message} Try ${attempt} of ${TRIES}.`);
		}
	}
}
