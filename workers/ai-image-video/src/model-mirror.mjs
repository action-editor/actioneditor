/**
 * model-mirror.mjs — One mirror for every baked-model miss.
 *
 * huggingface.co intermittently 403s SaladCloud's datacenter IPs, so anything
 * not baked into the image needs a second source that those IPs can reach. Both
 * interceptors need identical semantics for that — same base, same auth header,
 * same self-healing write to disk — so they share this rather than keeping two
 * copies that drift.
 *
 * `HF_MIRROR_BASE` should hold the Hugging Face URL layout under it:
 *
 *   {HF_MIRROR_BASE}/<repo>/resolve/<rev>/<path>
 *
 * which is what scripts/mirror-models.mjs uploads and what the app's
 * /api/model-proxy already serves. One layout covers both interceptors:
 * hf-cache.mjs passes the intercepted pathname straight through, and
 * local-models.mjs translates a flat pack filename back to its repo path via the
 * bake manifest.
 *
 * Two bases are tried in order — the bucket, then the app's proxy — so a bucket that
 * is empty or missing a file degrades to the proxy rather than to huggingface.co,
 * which is the IP block being routed around. The proxy alone is enough to make every
 * feature work, including the flat packs, since the manifest turns their filenames
 * back into Hugging Face paths; the bucket exists because proxied bytes are billed as
 * app bandwidth and bounded by the function timeout, which is tight for a 1GB GGUF.
 */

import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

function appProxyBase() {
	const appBase = (process.env.WORKER_APP_BASE_URL || "").replace(/\/$/, "");
	return appBase ? `${appBase}/api/model-proxy` : "";
}

/**
 * Bases to try, in order: the explicit mirror, then the app's own proxy.
 *
 * Both, not one or the other. Setting HF_MIRROR_BASE used to *replace* the proxy,
 * which made pointing it at a bucket before the bucket was populated strictly worse
 * than leaving it unset — a miss went straight to huggingface.co, which is the IP
 * block this whole module exists to route around. Trying the proxy after the bucket
 * means a half-filled bucket degrades to the previous behaviour instead of past it.
 *
 * Read per call rather than at module scope: the container sets these before the
 * worker starts either way, but a module-scope read makes the value depend on import
 * order, which is a property worth not having in the module that decides whether a
 * model is reachable.
 */
export function mirrorBases() {
	const explicit = (process.env.HF_MIRROR_BASE || "").replace(/\/$/, "");
	const proxy = appProxyBase();
	// A base that cannot resolve is dropped rather than tried: leaving it in would
	// spend a doomed request on every single model lookup, and the whole point of an
	// ordered chain is that a broken tier costs nothing.
	const usable = explicit && !mirrorBaseProblem() ? explicit : "";
	// Deduped, because the explicit value is often the proxy spelled out.
	return [usable, proxy].filter(
		(base, i, all) => base && all.indexOf(base) === i,
	);
}

/**
 * Ordered download URLs for a stack-plan file row.
 *
 * Same layout the bucket uses: `{base}/<repo>/resolve/<rev>/<path>`. Mirror
 * bases first, then huggingface.co for real HF repos, then an explicit `url`
 * (GitHub releases) last. GitHub anonymous release downloads now return login
 * HTML, so a GitHub-hosted file must not lead with that URL; the mirror
 * bucket is tried first.
 */
export function fileDownloadUrls(entry) {
	const urls = [];
	const rev = entry.revision || "main";
	if (entry.repo && entry.hfPath) {
		const rel = `/${entry.repo}/resolve/${rev}/${entry.hfPath}`;
		for (const base of mirrorBases()) {
			urls.push(`${base.replace(/\/$/, "")}${rel}`);
		}
		const githubOrigin =
			typeof entry.url === "string" && /github\.com/i.test(entry.url);
		if (!githubOrigin) {
			urls.push(
				`https://huggingface.co/${entry.repo}/resolve/${rev}/${entry.hfPath}`,
			);
		}
	}
	if (entry.url) urls.push(entry.url);
	return [...new Set(urls)];
}

let warnedAboutBase = false;

/**
 * Say once, loudly, that the configured base is being ignored.
 *
 * Called at boot instead of throwing. An earlier version refused to start on a bad
 * base, reasoning that a silent mirror is worse than a visible failure. That was the
 * wrong trade and it caused an outage: HF_MIRROR_BASE is one tier of three, with the
 * app proxy and then the live network behind it, so a typo in an optional optimisation
 * took the whole container down — and because Salad reallocates a container that never
 * binds a port, the symptom was nodes cycling through download/start forever rather
 * than anything naming the variable.
 *
 * A warning keeps the diagnosis (the message is identical) without letting one env var
 * decide whether the worker exists.
 */
export function warnIfMirrorBaseUnusable() {
	const problem = mirrorBaseProblem();
	if (!problem || warnedAboutBase) return problem;
	warnedAboutBase = true;
	console.warn(
		`[model-mirror] ignoring HF_MIRROR_BASE — ${problem}\n` +
			"[model-mirror] falling back to the app's /api/model-proxy, which serves every" +
			" model including the flat packs. Fix the value to restore direct bucket reads.",
	);
	return problem;
}

// The app's model-proxy may require a shared secret. A public bucket ignores an
// unknown header, so sending it unconditionally is safe either way.
function mirrorToken() {
	return process.env.MODEL_PROXY_TOKEN || process.env.SALAD_CONTROL_TOKEN || "";
}

/**
 * Why a configured base can never work, or null.
 *
 * A mirror miss falls through by design, so a malformed base raises nothing on its own.
 * The shape is therefore checked at boot and reported — see warnIfMirrorBaseUnusable —
 * but only reported: nothing here is fatal, and reachability is a runtime property that
 * this cannot judge anyway.
 */
export function mirrorBaseProblem() {
	// Only the value a human typed. The proxy base is derived from a URL that
	// assertConfig already requires, so it cannot be malformed on its own.
	const base = (process.env.HF_MIRROR_BASE || "").replace(/\/$/, "");
	if (!base) return null;

	let url;
	try {
		url = new URL(base);
	} catch {
		return `HF_MIRROR_BASE is not a URL: ${base}`;
	}
	const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
	if (url.protocol !== "https:" && !local) {
		return `HF_MIRROR_BASE must be https, got ${url.protocol}//${url.hostname}`;
	}

	// A filename on the end means an object URL was pasted where a prefix belongs.
	// The worker appends /<repo>/resolve/<rev>/<path>, so every request 404s.
	const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
	if (/\.(json|onnx|onnx_data|gguf|bin|txt|model|vocab|merges|wasm)$/i.test(last)) {
		return `HF_MIRROR_BASE points at a single file ("${last}") rather than a prefix. The worker appends /<repo>/resolve/<rev>/<path> to it, so every model lookup would 404. Use the bucket prefix that scripts/mirror-models.mjs prints.`;
	}
	return null;
}

/**
 * GET `{MIRROR_BASE}{pathname}{search}`.
 *
 * Returns `{ body, contentType }`, or null for every failure — a miss here is
 * always recoverable by falling through to the live network, so it must not
 * throw into a Playwright route handler.
 */
export async function fetchFromMirror(pathname, search = "") {
	const token = mirrorToken();
	for (const base of mirrorBases()) {
		try {
			const resp = await fetch(base + pathname + search, {
				redirect: "follow",
				headers: token ? { "x-model-proxy-token": token } : undefined,
			});
			if (!resp.ok) continue;
			return {
				body: Buffer.from(await resp.arrayBuffer()),
				contentType: resp.headers.get("content-type") || "",
			};
		} catch {
			// Try the next base; only an exhausted list is a miss.
		}
	}
	return null;
}

/**
 * Whether some mirror base can serve `pathname`, without downloading it.
 *
 * This is what makes a lean image checkable at build time. A weight left out of the
 * bake is fine only while the mirror actually has it, and "not baked" and
 * "nowhere to be found" look identical in production — both surface as a feature
 * reporting that no model is installed, hours later, on a customer's job. A HEAD per
 * required file turns that into a failed build.
 *
 * Range rather than method: Supabase's public object endpoint answers HEAD with 400
 * on some paths that GET serves perfectly well, so asking for the first byte is the
 * portable way to ask "does this exist" without paying for the body.
 */
export async function mirrorHas(pathname, search = "") {
	const token = mirrorToken();
	for (const base of mirrorBases()) {
		try {
			const resp = await fetch(base + pathname + search, {
				redirect: "follow",
				headers: {
					Range: "bytes=0-0",
					...(token ? { "x-model-proxy-token": token } : {}),
				},
			});
			if (resp.ok) {
				// Don't leave the socket holding a body nobody reads.
				await resp.arrayBuffer().catch(() => {});
				return true;
			}
		} catch {
			// Try the next base; only an exhausted list is a miss.
		}
	}
	return false;
}

/**
 * Persist a mirrored file so the next request for it — any context, any job on
 * this node — is served from disk. Salad instances live for hours, so this turns
 * a per-request download into a once-per-node one.
 */
export async function cacheToDisk(path, body) {
	try {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, body);
	} catch {
		// Non-fatal: the caller already holds the bytes it needs to serve.
	}
}

let partialSeq = 0;

function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e?.code === "EPERM";
	}
}

/** Remove partial downloads of `dest` left by a process that no longer exists. */
export async function sweepStalePartials(dest, alive = processAlive) {
	const prefix = `${basename(dest)}.`;
	let names;
	try {
		names = await readdir(dirname(dest));
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(prefix) || !name.endsWith(".partial")) continue;
		const owner = /^(\d+)(?:-\d+)?$/.exec(name.slice(prefix.length, -".partial".length));
		if (!owner || alive(Number(owner[1]))) continue;
		await rm(join(dirname(dest), name), { force: true });
	}
}

/**
 * Write a stream to `dest` so the path only ever holds a whole file. The bytes
 * go to a name private to this process and are renamed once the size checks
 * out, so a killed download leaves nothing that reads as finished, and two
 * processes fetching one file cannot delete or truncate each other's work.
 *
 * @param {NodeJS.ReadableStream} source
 * @param {string} dest
 * @param {number} [expectedSize] bytes; 0 when unknown
 * @returns {Promise<number>} bytes written
 */
export async function saveAtomically(source, dest, expectedSize = 0) {
	const partial = `${dest}.${process.pid}-${++partialSeq}.partial`;
	try {
		await pipeline(source, createWriteStream(partial));
		const written = (await stat(partial)).size;
		if (expectedSize > 0 && written !== expectedSize) {
			throw new Error(`wrote ${written} bytes, expected ${expectedSize}`);
		}
		await rename(partial, dest);
		return written;
	} catch (e) {
		await rm(partial, { force: true });
		throw e;
	}
}
