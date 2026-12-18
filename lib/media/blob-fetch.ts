/**
 * Download a media URL into a Blob without ever waiting forever.
 *
 * `await (await fetch(url)).blob()` has no timeout. When the transfer stops —
 * a CDN that stops sending, or Chrome's blob storage refusing more bytes on a
 * full disk — that await never settles, and whatever awaited it (editor_open's
 * job, an export) sits at its last progress mark for good. Here the body is
 * read chunk by chunk and the download is aborted once no bytes have arrived
 * for `stallMs`, so a slow but moving download of a large file still finishes
 * while a dead one ends with an error.
 */

export const MEDIA_FETCH_STALL_MS = 30_000;

/**
 * Bytes held as loose chunks before they are folded into a Blob. Chrome keeps a
 * large Blob on disk, so folding keeps a multi-hundred-MB download from sitting
 * in the JS heap until it completes.
 */
const FOLD_BYTES = 32 * 1024 * 1024;

export interface FetchMediaBlobOptions {
	/** Abort when no bytes arrive for this long. Default {@link MEDIA_FETCH_STALL_MS}. */
	stallMs?: number;
	/** Abort when the whole download takes longer than this. Default: no cap. */
	totalMs?: number;
	signal?: AbortSignal;
	/** Tests replace this. */
	fetchImpl?: typeof fetch;
}

export async function fetchMediaBlob(
	url: string,
	opts: FetchMediaBlobOptions = {},
): Promise<Blob> {
	const stallMs = opts.stallMs ?? MEDIA_FETCH_STALL_MS;
	const fetchImpl = opts.fetchImpl ?? fetch;
	const controller = new AbortController();
	let failure: Error | null = null;
	let rejectAborted: (err: Error) => void = () => {};
	// Raced against every await below, so the download ends even when the fetch
	// implementation ignores the abort signal.
	const aborted = new Promise<never>((_, reject) => {
		rejectAborted = reject;
	});
	aborted.catch(() => {});
	const abort = (err: Error) => {
		if (failure) return;
		failure = err;
		controller.abort(err);
		rejectAborted(err);
	};

	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	const armStall = () => {
		if (stallTimer) clearTimeout(stallTimer);
		stallTimer = setTimeout(
			() =>
				abort(
					new Error(
						`Media download stalled: no data for ${Math.round(stallMs / 1000)} s from ${url}`,
					),
				),
			stallMs,
		);
	};
	const totalTimer =
		opts.totalMs && opts.totalMs > 0
			? setTimeout(
					() =>
						abort(
							new Error(
								`Media download took longer than ${Math.round((opts.totalMs ?? 0) / 1000)} s: ${url}`,
							),
						),
					opts.totalMs,
				)
			: undefined;
	const onOuterAbort = () =>
		abort(
			opts.signal?.reason instanceof Error
				? opts.signal.reason
				: new Error("Media download aborted"),
		);
	if (opts.signal?.aborted) onOuterAbort();
	opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	try {
		if (failure) throw failure;
		armStall();
		const res = await Promise.race([
			fetchImpl(url, { signal: controller.signal }),
			aborted,
		]);
		if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
		const type = res.headers.get("content-type") ?? "";
		if (!res.body) {
			armStall();
			return await Promise.race([res.blob(), aborted]);
		}
		reader = res.body.getReader();
		const parts: Blob[] = [];
		let loose: Uint8Array[] = [];
		let looseBytes = 0;
		for (;;) {
			armStall();
			const { done, value } = await Promise.race([reader.read(), aborted]);
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			loose.push(value);
			looseBytes += value.byteLength;
			if (looseBytes >= FOLD_BYTES) {
				parts.push(new Blob(loose as BlobPart[]));
				loose = [];
				looseBytes = 0;
			}
		}
		if (loose.length > 0) parts.push(new Blob(loose as BlobPart[]));
		return new Blob(parts, { type });
	} catch (err) {
		throw failure ?? err;
	} finally {
		if (stallTimer) clearTimeout(stallTimer);
		if (totalTimer) clearTimeout(totalTimer);
		opts.signal?.removeEventListener("abort", onOuterAbort);
		if (failure && reader) reader.cancel(failure).catch(() => {});
	}
}

const inFlight = new Map<string, Promise<Blob>>();

/**
 * {@link fetchMediaBlob}, shared by URL while a download is running: an export
 * that starts while editor_open's background download of the same source is
 * under way waits for that download instead of starting a second copy.
 * The caller's signal is not honoured once joined, so pass none.
 */
export function fetchMediaBlobShared(
	url: string,
	opts: Omit<FetchMediaBlobOptions, "signal"> = {},
): Promise<Blob> {
	const running = inFlight.get(url);
	if (running) return running;
	const started = fetchMediaBlob(url, opts).finally(() => {
		if (inFlight.get(url) === started) inFlight.delete(url);
	});
	inFlight.set(url, started);
	return started;
}
