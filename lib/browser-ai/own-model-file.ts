/**
 * The files of a person's own model in this browser's storage: putting one in
 * from their computer, and taking one out again.
 *
 * The engine (wllama) keeps what it downloads in the origin's private storage
 * as `cache/<sha1 of the address>_<file name>`, beside a `__metadata__` twin
 * that names the address and the size, and loads a model from there without a
 * request when both agree (model-storage.ts reads the same two). A file the
 * person chose is written the same way under a made-up address
 * (own-models.ts `ownFileUrl`), so every tab, the preload and the Director find
 * it as they find a downloaded one. It is a copy: a web page may not read the
 * original again after a reload.
 *
 * wllama has a `CacheManager.write` for this. In 3.4.1 it saves the file under
 * a name nothing looks for, so it is not used.
 */

import { ggufFileUrls, hasRoomFor, isGgufCached, requestPersistentStorage, sha1Hex } from "./model-storage";

/** There is less storage left than the copy needs. */
export class OwnModelRoomError extends Error {
	override readonly name = "OwnModelRoomError";
	constructor(readonly bytes: number) {
		super("no room for the model's copy");
	}
}

const META = "__metadata__";

async function cacheDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
	const root = await navigator.storage.getDirectory();
	return create ? root.getDirectoryHandle("cache", { create: true }) : root.getDirectoryHandle("cache").catch(() => null);
}

/** The name the engine stores `url` under (wllama's urlToFileName). */
async function storedName(url: string): Promise<string> {
	const hash = await sha1Hex(url);
	if (!hash) throw new Error("this browser cannot store models");
	return `${hash}_${url.split("/").pop()}`;
}

/** One load, download or copy of a model at a time in this browser: public/wllama/llm-worker.js takes the same lock. */
async function withModelLock(url: string, signal: AbortSignal | undefined, fn: () => Promise<void>): Promise<void> {
	const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
	await (locks ? locks.request(`wllama-model:${url}`, signal ? { signal } : {}, fn) : fn());
}

/** Whether this browser can hold a copy at all (a private window of some browsers cannot). */
export function canStoreOwnFiles(): boolean {
	return (
		typeof navigator !== "undefined" &&
		!!navigator.storage?.getDirectory &&
		typeof FileSystemFileHandle !== "undefined" &&
		"createWritable" in FileSystemFileHandle.prototype
	);
}

/**
 * Copy the parts of a model (in order) into the engine's storage under `url`.
 * Throws `OwnModelRoomError` when they do not fit, and "Stopped" when `signal`
 * aborts; either way nothing of them stays behind.
 */
export async function copyOwnModelIn(
	url: string,
	files: readonly File[],
	opts: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<void> {
	const total = files.reduce((sum, f) => sum + f.size, 0);
	// The very file is here already: the person chose it a second time.
	if ((await isGgufCached(url)) === true) return;
	if ((await hasRoomFor(total)) === false) throw new OwnModelRoomError(total);
	// A copy the browser may clear by itself would ask for the file again at a bad moment.
	await requestPersistentStorage();
	const parts = ggufFileUrls(url);
	try {
		await withModelLock(url, opts.signal, async () => {
			const dir = await cacheDir(true);
			if (!dir) throw new Error("this browser cannot store models");
			let done = 0;
			// The first part last: with it in place and another missing, the engine would list a model it cannot open.
			for (let i = files.length - 1; i >= 0; i--) {
				await writePart(dir, parts[i], files[i], opts.signal, (n) => {
					done += n;
					opts.onProgress?.(done, total);
				});
			}
		});
	} catch (err) {
		await deleteOwnModelFiles(url).catch(() => {});
		if (opts.signal?.aborted) throw new Error("Stopped");
		if (err instanceof DOMException && err.name === "QuotaExceededError") throw new OwnModelRoomError(total);
		throw err;
	}
}

async function writePart(
	dir: FileSystemDirectoryHandle,
	url: string,
	file: File,
	signal: AbortSignal | undefined,
	onBytes: (n: number) => void,
): Promise<void> {
	const name = await storedName(url);
	const count = new TransformStream<Uint8Array, Uint8Array>({
		transform(piece, controller) {
			onBytes(piece.byteLength);
			controller.enqueue(piece);
		},
	});
	const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
	// Closing the writer is what puts the file there: a copy that stops leaves an empty one, which the caller deletes.
	await file.stream().pipeThrough(count).pipeTo(out, { signal });
	const meta = await (await dir.getFileHandle(`${META}${name}`, { create: true })).createWritable();
	await meta.write(JSON.stringify({ originalURL: url, originalSize: file.size, etag: "" }));
	await meta.close();
}

/** A worker that was just ended holds its files a moment longer. */
const STILL_OPEN = new Set(["NoModificationAllowedError", "InvalidStateError"]);
const DELETE_TRIES = 10;
const DELETE_WAIT_MS = 300;

async function removeStored(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
	for (let tries = 1; ; tries++) {
		try {
			await dir.removeEntry(name);
			return;
		} catch (err) {
			const why = err instanceof DOMException ? err.name : "";
			if (why === "NotFoundError") return;
			// Open for longer than that is another tab at work with it: the caller's to hear about.
			if (!STILL_OPEN.has(why) || tries >= DELETE_TRIES) throw err;
			await new Promise((resolve) => setTimeout(resolve, DELETE_WAIT_MS));
		}
	}
}

/** Delete what is stored of a model, a stopped download's half of it too. */
export async function deleteOwnModelFiles(url: string): Promise<void> {
	if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return;
	const dir = await cacheDir(false);
	if (!dir) return;
	for (const part of ggufFileUrls(url)) {
		const name = await storedName(part);
		// The note goes first: a file without one is never taken for a whole model.
		await removeStored(dir, `${META}${name}`);
		await removeStored(dir, name);
	}
}
