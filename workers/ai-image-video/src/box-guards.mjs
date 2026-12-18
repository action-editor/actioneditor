/**
 * box-guards.mjs — Checks a box makes on what it is handed, before it acts.
 *
 * Every rule here is decided from the box's own environment, never from the
 * pending answer or a job's arguments: a server answer that has been tampered
 * with must not be able to widen what the box accepts.
 *
 *   safeTokenEqual            constant-time secret comparison (control token, REST keys)
 *   chromeIgnoreHttpsErrors   certificate errors are ignored only for a loopback app (local dev)
 *   checkRefUrl / assertRefUrl
 *                             an http(s) picture/audio URL a job names: no loopback,
 *                             private, link-local or metadata hosts
 *   guardedFetch              fetch with checkRefUrl on the URL and on every redirect
 *   isAllowedLocalRef / assertAllowedLocalRef
 *                             a file path a job names: only inside folders the
 *                             worker itself writes job files to, or a file it wrote
 *                             (allowLocalRefFile, from writeComfyInput)
 *   isSafeComfyInputName      a Comfy input name stays inside Comfy's input folder
 *
 * Ships in the runtime pack (src/*.mjs). Also imported by workers/vision and
 * workers/gpu-panel, which take it only with their own image.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

// ─── Secrets ─────────────────────────────────────────────────────────────────

/** @typedef {Record<string, string | undefined>} GuardEnv */

function digest(value) {
	return createHash("sha256").update(String(value ?? ""), "utf8").digest();
}

/**
 * True when `presented` equals `expected`, compared in constant time over
 * SHA-256 digests (equal length whatever the inputs). An empty `expected`
 * never matches: an unset secret must not open a route.
 */
export function safeTokenEqual(presented, expected) {
	if (typeof expected !== "string" || !expected) return false;
	if (typeof presented !== "string" || !presented) return false;
	return timingSafeEqual(digest(presented), digest(expected));
}

/** True when `presented` equals any non-empty entry of `keys` (each compared in constant time). */
export function safeTokenIn(presented, keys) {
	let hit = false;
	for (const key of Array.isArray(keys) ? keys : []) {
		// No early exit: the time does not say which key matched.
		if (safeTokenEqual(presented, key)) hit = true;
	}
	return hit;
}

// ─── Hosts ───────────────────────────────────────────────────────────────────

function bareHost(hostname) {
	return String(hostname ?? "")
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

function ipv4Parts(host) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHost(hostname) {
	const h = bareHost(hostname);
	if (!h) return false;
	if (h === "localhost" || h.endsWith(".localhost")) return true;
	if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
	const v4 = ipv4Parts(h.replace(/^::ffff:/, ""));
	return Boolean(v4 && v4[0] === 127);
}

/**
 * Hosts a job's URL may not name: loopback, unspecified, RFC 1918, CGNAT,
 * link-local (cloud metadata at 169.254.169.254), IPv6 unique-local and
 * link-local, and the metadata / .internal / .local names. Literal checks
 * only: a public name that resolves to a private address is not caught here.
 */
export function isPrivateHost(hostname) {
	const h = bareHost(hostname);
	if (!h) return true;
	if (isLoopbackHost(h)) return true;
	if (h === "metadata.google.internal" || h.endsWith(".internal") || h.endsWith(".local")) return true;
	if (h === "0.0.0.0" || h === "::" || h === "0:0:0:0:0:0:0:0") return true;
	const v4 = ipv4Parts(h.replace(/^::ffff:/, ""));
	if (v4) {
		const [a, b] = v4;
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
		return false;
	}
	if (h.includes(":")) {
		if (/^f[cd][0-9a-f]{2}:/.test(h)) return true; // fc00::/7
		if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // fe80::/10
	}
	return false;
}

function hostOf(url) {
	try {
		return new URL(String(url ?? "")).hostname;
	} catch {
		return "";
	}
}

function listEnv(raw) {
	return String(raw ?? "")
		.split(/[,\s]+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * Whether the box's headless Chrome may ignore certificate errors: only when
 * the app it loads is on this machine (local development against a
 * self-signed https://localhost). The setting is context-wide, so on a real
 * box (https app with a valid certificate) it stays off.
 */
export function chromeIgnoreHttpsErrors(appBaseUrl) {
	const host = hostOf(appBaseUrl);
	return Boolean(host) && isLoopbackHost(host);
}

/**
 * The desktop app (Electron) runs these job modules too (desktop/src/comfy*.ts),
 * for its owner on their own computer, with pictures in its own folders and a
 * ComfyUI on localhost. Its file and host rules are its own: the checks below
 * keep its behaviour as it was and apply to worker boxes and the GPU panel.
 */
function onDesktopApp() {
	return typeof process.versions?.electron === "string";
}

// ─── URLs a job names ────────────────────────────────────────────────────────

/**
 * Whether a URL a job names may be fetched. Only http(s); never a private
 * host, except:
 *   - the app's own host (WORKER_APP_BASE_URL), whatever it is;
 *   - hosts listed in WORKER_REF_ALLOW_HOSTS (comma-separated, exact names);
 *   - any host at all when the app itself is on a private host (local dev,
 *     where storage is http://127.0.0.1:54321 too).
 * Returns `{ ok: true, url }` or `{ ok: false, reason }`.
 */
export function checkRefUrl(raw, env = /** @type {GuardEnv} */ (process.env)) {
	let url;
	try {
		url = new URL(String(raw ?? "").trim());
	} catch {
		return { ok: false, reason: "not a URL" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { ok: false, reason: `scheme ${url.protocol} is not allowed` };
	}
	if (url.username || url.password) return { ok: false, reason: "credentials in the URL are not allowed" };
	const host = bareHost(url.hostname);
	if (!isPrivateHost(host)) return { ok: true, url };
	if (onDesktopApp()) return { ok: true, url };
	const appHost = bareHost(hostOf(env.WORKER_APP_BASE_URL || env.PUBLIC_APP_URL || ""));
	if (appHost && host === appHost) return { ok: true, url };
	if (appHost && isPrivateHost(appHost)) return { ok: true, url };
	const extra = listEnv(env.WORKER_REF_ALLOW_HOSTS).map(bareHost);
	if (extra.includes(host)) return { ok: true, url };
	return { ok: false, reason: `host ${host} is not allowed` };
}

/** checkRefUrl, throwing. The message names the host but never the query (it may hold a signature). */
export function assertRefUrl(raw, env = /** @type {GuardEnv} */ (process.env)) {
	const verdict = checkRefUrl(raw, env);
	if (!verdict.ok) throw new Error(`refused a job URL: ${verdict.reason}`);
	return verdict.url;
}

/**
 * fetch() for a URL a job names: checkRefUrl on the URL and on every redirect
 * (followed by hand, at most `maxRedirects`), so a public link cannot bounce
 * the box to its own Comfy, the control port or cloud metadata.
 */
export async function guardedFetch(raw, init = {}, { env = /** @type {GuardEnv} */ (process.env), maxRedirects = 5, fetchImpl = fetch } = {}) {
	let url = assertRefUrl(raw, env).toString();
	for (let hop = 0; ; hop++) {
		const res = await fetchImpl(url, { ...init, redirect: "manual" });
		const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.("location") : null;
		if (!location) return res;
		if (hop >= maxRedirects) throw new Error("refused a job URL: too many redirects");
		url = assertRefUrl(new URL(location, url).toString(), env).toString();
	}
}

// ─── Files a job names ───────────────────────────────────────────────────────

const extraLocalRoots = new Set();
/** Single files this process wrote for a job (writeComfyInput), newest last. */
const writtenFiles = new Set();
const WRITTEN_FILES_CAP = 2000;

/** A file the worker itself just wrote for a job: a later step may read it back by path. */
export function allowLocalRefFile(path) {
	if (typeof path !== "string" || !isAbsolute(path)) return;
	const p = real(path) ?? resolve(path);
	writtenFiles.delete(p);
	writtenFiles.add(p);
	while (writtenFiles.size > WRITTEN_FILES_CAP) writtenFiles.delete(writtenFiles.values().next().value);
}

/**
 * A Comfy input name a job may name: relative, no `..` segment, no NUL. The
 * caller joins it under Comfy's input folder; this keeps the join inside it.
 */
export function isSafeComfyInputName(name) {
	if (typeof name !== "string" || !name || name.includes("\0")) return false;
	if (isAbsolute(name) || /^[a-zA-Z]:/.test(name)) return false;
	return !name.split(/[\\/]+/).includes("..");
}

/** isSafeComfyInputName, throwing. */
export function assertSafeComfyInputName(name) {
	if (!isSafeComfyInputName(name)) throw new Error("refused a Comfy input name outside the input folder");
	return name;
}

/** Folders the caller writes job files to (the GPU panel's job and output folders). */
export function allowLocalRefRoots(paths) {
	for (const p of Array.isArray(paths) ? paths : [paths]) {
		if (typeof p === "string" && isAbsolute(p)) extraLocalRoots.add(resolve(p));
	}
}

function real(p) {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

/** @param {GuardEnv} env */
function panelRoots(env) {
	const runningPanel =
		Boolean(env.EC_PANEL_DIR || env.EC_PANEL_HOST) || /gpu-panel\.mjs$/.test(String(process.argv?.[1] ?? ""));
	if (!runningPanel) return [];
	const data = env.EC_PANEL_DIR || join(homedir(), "ec-gpu-panel");
	const comfy = env.COMFY_DIR || join(env.EC_APP_ROOT || "/app", "comfy", "ComfyUI");
	return [
		join(data, "jobs"),
		join(data, "outputs"),
		join(data, "incoming"),
		join(data, "still-cache"),
		join(comfy, "input"),
		join(comfy, "output"),
	];
}

/**
 * The folders a job-named file may be in:
 *   - the worker's own per-job temp folders (<tmp>/openreel-*; on the GPU panel also <tmp>/ec-*);
 *   - on the GPU panel, its job, output, upload and still-cache folders and Comfy's input/output
 *     (one owner per machine);
 *   - WORKER_LOCAL_REF_ROOTS (comma-separated absolute paths) and allowLocalRefRoots.
 * Never the Chrome profiles, /proc, /etc, the model store or another user's Comfy output on a
 * shared box.
 */
export function localRefRoots(env = /** @type {GuardEnv} */ (process.env)) {
	const roots = [
		...panelRoots(env),
		...listEnv(env.WORKER_LOCAL_REF_ROOTS).filter((p) => isAbsolute(p)),
		...extraLocalRoots,
	];
	return [...new Set(roots.map((p) => real(p) ?? resolve(p)))];
}

/** @param {GuardEnv} env */
function tempPrefixes(env) {
	return panelRoots(env).length > 0 ? ["openreel-", "ec-"] : ["openreel-"];
}

function inside(child, root) {
	return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Whether a job may name this file. The path is resolved through symlinks
 * first, so `..` and a link out of an allowed folder are both refused. A file
 * that does not exist is refused too.
 */
export function isAllowedLocalRef(path, env = /** @type {GuardEnv} */ (process.env)) {
	if (typeof path !== "string" || !path || path.includes("\0")) return false;
	if (!isAbsolute(path)) return false;
	const file = real(path);
	if (!file) return false;
	if (onDesktopApp()) return true;
	if (writtenFiles.has(file)) return true;
	const tmp = real(tmpdir()) ?? resolve(tmpdir());
	if (inside(file, tmp) && file !== tmp) {
		const first = file.slice(tmp.length).replace(/^[\\/]+/, "").split(/[\\/]/)[0] ?? "";
		if (tempPrefixes(env).some((prefix) => first.startsWith(prefix)) && file !== join(tmp, first)) return true;
	}
	return localRefRoots(env).some((root) => inside(file, root) && file !== root);
}

/** isAllowedLocalRef, throwing. */
export function assertAllowedLocalRef(path, env = /** @type {GuardEnv} */ (process.env)) {
	if (!isAllowedLocalRef(path, env)) throw new Error("refused a job file outside this box's job folders");
	return path;
}
