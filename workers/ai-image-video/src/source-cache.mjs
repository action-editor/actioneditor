/**
 * A source video on the box's own disk, downloaded once.
 *
 * The passes used to read the CDN directly: the index, segments and captions
 * each pulled the whole file into memory, and the who-is-talking pass let
 * ffmpeg stream the URL for the sound, 24 stills and every clip it scored.
 * The HighLevel CDN resets long connections (Jordan Hale "ATE", 2026-11-06:
 * `[tls] Error in the pull function ... Connection reset by peer`), so one
 * reset failed a file outright.
 *
 * Now a pass asks `localSource(file)` for a path. The download streams to
 * disk, picks up where it stopped (`Range`) after a reset, a stall or a 5xx,
 * and is shared: a second pass on the same box for the same file, or two at
 * once, read the same copy. Copies stay after a job for the next pass and
 * are evicted, least recently used first, when the disk runs short or they
 * have sat idle for SOURCE_IDLE_MS.
 *
 * `retryFileOnce` is the pass loops' one retry of a whole file after a
 * network-class error.
 */

import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { open, rename, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJobCancelledError, jobSignal, throwIfJobCancelled } from "./job-cancel.mjs";

export const SOURCE_CACHE_DIR = process.env.SOURCE_CACHE_DIR || join(tmpdir(), "vision-sources");
/** Download attempts per file, each resuming where the last stopped. */
export const DOWNLOAD_ATTEMPTS = 6;
/** A download that receives nothing for this long is dropped and resumed. */
export const DOWNLOAD_IDLE_MS = 60_000;
/** Disk kept free beyond the file being downloaded. */
export const DISK_HEADROOM_BYTES = 2 * 1024 ** 3;
/** An unused copy is deleted after this long. */
export const SOURCE_IDLE_MS = 3 * 3600_000;
/** Wait before a file's one retry. */
export const FILE_RETRY_WAIT_MS = 20_000;

const NETWORK_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EPIPE",
	"EAI_AGAIN",
	"ENETUNREACH",
	"ENETDOWN",
	"EHOSTUNREACH",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_CLOSED",
]);

const NETWORK_TEXT =
	/connection reset|reset by peer|error in the pull function|fetch failed|socket hang up|timed? ?out|terminated|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|Server returned 5\d\d|HTTP error 5\d\d|download stalled|short download|fetch 5\d\d|fetch 429|fetch 408|I\/O error/i;

/**
 * True for an error a second try could fix: a dropped or reset connection, a
 * timeout, a stall, a 5xx, 429 or 408, or ffmpeg reporting the same while it
 * read a URL. A cancel or a lost job never is.
 */
export function isNetworkError(err) {
	if (!err || isJobCancelledError(err)) return false;
	if (err.network === true) return true;
	if (err.network === false) return false;
	for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
		if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
		if (e.name === "TimeoutError") return true;
	}
	const text = [err.message, err.cause?.message, err.cause?.code].filter(Boolean).join(" ");
	return NETWORK_TEXT.test(text);
}

function httpError(status, url) {
	const err = new Error(`fetch ${status} ${String(url).split("?")[0]}`);
	err.status = status;
	err.network = status >= 500 || status === 429 || status === 408;
	return err;
}

/** `bytes a-b/T` → T, else null. */
function totalFromContentRange(value) {
	const m = /\/(\d+)\s*$/.exec(String(value ?? ""));
	return m ? Number(m[1]) : null;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stream `url` to `dest`. After a reset, a stall (no bytes for `idleMs`), or
 * a 5xx/429/408, it waits and asks for the rest with `Range`; a server that
 * answers the whole file again starts the copy over. Throws the last error
 * after `attempts` (its `network` flag says whether a retry might help).
 *
 * deps: { fetch, sleep, attempts, idleMs, onProgress({ bytes, total }), log }
 */
export async function downloadToFile(url, dest, deps = {}) {
	const doFetch = deps.fetch ?? fetch;
	const sleep = deps.sleep ?? realSleep;
	const attempts = deps.attempts ?? DOWNLOAD_ATTEMPTS;
	const idleMs = deps.idleMs ?? DOWNLOAD_IDLE_MS;
	const log = deps.log ?? ((...a) => console.warn("[source]", ...a));
	const jobAbort = jobSignal();
	let have = 0;
	let total = null;
	let lastError = null;
	await rm(dest, { force: true });
	for (let attempt = 1; attempt <= attempts; attempt++) {
		throwIfJobCancelled();
		const controller = new AbortController();
		const onJobAbort = () => controller.abort(jobAbort?.reason);
		jobAbort?.addEventListener("abort", onJobAbort, { once: true });
		let idle = null;
		const arm = () => {
			clearTimeout(idle);
			idle = setTimeout(() => {
				const err = new Error(`download stalled for ${Math.round(idleMs / 1000)}s`);
				err.network = true;
				controller.abort(err);
			}, idleMs);
		};
		let fh = null;
		try {
			arm();
			const res = await doFetch(url, {
				headers: have > 0 ? { Range: `bytes=${have}-` } : {},
				signal: controller.signal,
			});
			if (have > 0 && res.status === 416 && total !== null && have >= total) {
				await res.body?.cancel?.().catch(() => {});
				return { path: dest, bytes: have, attempts: attempt };
			}
			if (!res.ok) {
				await res.body?.cancel?.().catch(() => {});
				throw httpError(res.status, url);
			}
			if (have > 0 && res.status !== 206) {
				// The server sent the whole file again: start the copy over.
				have = 0;
			}
			if (res.status === 206) {
				total = totalFromContentRange(res.headers.get("content-range")) ?? total;
			} else {
				const len = Number(res.headers.get("content-length"));
				total = Number.isFinite(len) && len > 0 ? len : null;
			}
			fh = await open(dest, have > 0 ? "a" : "w");
			if (!res.body) throw Object.assign(new Error("empty body"), { network: true });
			for await (const chunk of res.body) {
				arm();
				await fh.write(chunk);
				have += chunk.byteLength;
				deps.onProgress?.({ bytes: have, total });
			}
			await fh.close();
			fh = null;
			if (total !== null && have < total) {
				throw Object.assign(new Error(`short download: ${have} of ${total} bytes`), { network: true });
			}
			return { path: dest, bytes: have, attempts: attempt };
		} catch (e) {
			const reason = controller.signal.aborted ? controller.signal.reason : null;
			const err = reason instanceof Error && !jobAbort?.aborted ? reason : e;
			if (fh) await fh.close().catch(() => {});
			// What is on disk is what the next attempt resumes from.
			have = await stat(dest).then((s) => s.size).catch(() => 0);
			lastError = err;
			throwIfJobCancelled();
			if (!isNetworkError(err) || attempt === attempts) break;
			const waitMs = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
			log(
				`download attempt ${attempt}/${attempts} failed at ${have}${total ? `/${total}` : ""} bytes: ${err?.message ?? err}; resuming in ${Math.round(waitMs / 1000)}s`,
			);
			await sleep(waitMs);
		} finally {
			clearTimeout(idle);
			jobAbort?.removeEventListener("abort", onJobAbort);
		}
	}
	await rm(dest, { force: true }).catch(() => {});
	throw lastError ?? new Error("download failed");
}

/** The cache key: the file's identity plus where it lives, without a signature that changes per job. */
export function sourceCacheKey(file) {
	const url = String(file?.url ?? "").trim();
	let where = url;
	try {
		const u = new URL(url);
		where = `${u.origin}${u.pathname}`;
	} catch {
		/* not a URL: the string itself */
	}
	const provider = String(file?.provider ?? "").trim();
	const fileId = String(file?.fileId ?? "").trim();
	const id = provider && fileId ? `${provider}::${fileId}|${where}` : url;
	return createHash("sha1").update(id).digest("hex");
}

/**
 * The box's copies. `deps` (tests): { dir, download(url, dest), freeBytes(dir), now(), log }.
 */
export function createSourceCache(deps = {}) {
	const dir = deps.dir ?? SOURCE_CACHE_DIR;
	const download = deps.download ?? ((url, dest, opts) => downloadToFile(url, dest, opts));
	const freeBytes =
		deps.freeBytes ??
		(async (where) => {
			const s = await statfs(where);
			return Number(s.bavail) * Number(s.bsize);
		});
	const now = deps.now ?? Date.now;
	const log = deps.log ?? ((...a) => console.log("[source]", ...a));
	/** @type {Map<string, { path: string, size: number, refs: number, lastUsed: number, ready: Promise<void> | null }>} */
	const entries = new Map();
	let prepared = false;

	function prepare() {
		if (prepared) return;
		prepared = true;
		// Copies from an earlier process are not in this map: clear them.
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
	}

	async function drop(key, why) {
		const entry = entries.get(key);
		if (!entry || entry.refs > 0) return false;
		entries.delete(key);
		await rm(entry.path, { force: true }).catch(() => {});
		log(`dropped ${key.slice(0, 8)} (${Math.round(entry.size / 1024 ** 2)} MB, ${why})`);
		return true;
	}

	/** Delete idle copies past SOURCE_IDLE_MS, then the least recently used until `need` bytes are free. */
	async function makeRoom(need) {
		for (const [key, entry] of [...entries]) {
			if (entry.refs === 0 && now() - entry.lastUsed > SOURCE_IDLE_MS) await drop(key, "idle");
		}
		const idle = [...entries].filter(([, e]) => e.refs === 0 && !e.ready).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
		for (const [key] of idle) {
			const free = await freeBytes(dir).catch(() => Number.POSITIVE_INFINITY);
			if (free >= need) return;
			await drop(key, "disk");
		}
	}

	/**
	 * A local path for `file.url`, downloading it if this box has no copy.
	 * Call `release()` when the pass is done with it; the copy stays for the
	 * next pass until the disk needs the room.
	 */
	async function acquire(file, opts = {}) {
		const url = String(file?.url ?? "").trim();
		if (!url) throw new Error("the file has no URL");
		prepare();
		const key = sourceCacheKey(file);
		let entry = entries.get(key);
		if (!entry) {
			entry = { path: join(dir, `${key}.bin`), size: 0, refs: 0, lastUsed: now(), ready: null };
			entries.set(key, entry);
			const part = `${entry.path}.part`;
			entry.ready = (async () => {
				try {
					await makeRoom(DISK_HEADROOM_BYTES + (Number(opts.expectedBytes) || 0));
					const started = now();
					const got = await download(url, part, { onProgress: opts.onProgress });
					await rename(part, entry.path);
					entry.size = got?.bytes ?? (await stat(entry.path)).size;
					log(
						`downloaded ${key.slice(0, 8)}: ${Math.round(entry.size / 1024 ** 2)} MB in ${Math.round((now() - started) / 1000)}s` +
							(got?.attempts > 1 ? ` over ${got.attempts} attempts` : ""),
					);
				} catch (e) {
					// The part goes before the entry does: a retry that starts the moment
					// this rejects writes the same .part path, and a removal still in
					// flight would delete the retry's file under it.
					await rm(part, { force: true }).catch(() => {});
					entries.delete(key);
					throw e;
				}
			})();
			entry.ready
				.catch(() => {})
				.finally(() => {
					if (entries.get(key) === entry) entry.ready = null;
				});
		}
		entry.refs += 1;
		try {
			if (entry.ready) await entry.ready;
		} catch (e) {
			entry.refs -= 1;
			throw e;
		}
		entry.lastUsed = now();
		let released = false;
		return {
			path: entry.path,
			size: entry.size,
			release() {
				if (released) return;
				released = true;
				entry.refs = Math.max(0, entry.refs - 1);
				entry.lastUsed = now();
			},
		};
	}

	/** Run `fn(path)` on a local copy of the file, releasing it after. */
	async function withLocal(file, fn, opts) {
		const src = await acquire(file, opts);
		try {
			return await fn(src.path);
		} finally {
			src.release();
		}
	}

	return {
		acquire,
		withLocal,
		entries: () => [...entries].map(([key, e]) => ({ key, path: e.path, size: e.size, refs: e.refs, loading: Boolean(e.ready) })),
		drop,
	};
}

let shared = null;
/** The process's cache. */
export function sourceCache() {
	shared = shared ?? createSourceCache();
	return shared;
}

/** `fn(path)` on the box's local copy of `file` (anything with a `url`). */
export function withLocalSource(file, fn, opts) {
	return sourceCache().withLocal(file, fn, opts);
}

/**
 * Run one file's pass, and once more after FILE_RETRY_WAIT_MS when it failed
 * on the network. A cancel, a lost job or any other error is thrown as is.
 * deps: { sleep, log, waitMs }
 */
export async function retryFileOnce(label, fn, deps = {}) {
	const sleep = deps.sleep ?? realSleep;
	const log = deps.log ?? ((...a) => console.warn("[source]", ...a));
	try {
		return await fn(1);
	} catch (e) {
		if (e?.stopPass === true || !isNetworkError(e)) throw e;
		const waitMs = deps.waitMs ?? FILE_RETRY_WAIT_MS;
		log(`${label}: network error (${e?.message ?? e}); trying the file once more in ${Math.round(waitMs / 1000)}s`);
		await sleep(waitMs);
		throwIfJobCancelled();
		return await fn(2);
	}
}
