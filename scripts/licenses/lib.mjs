// Shared by scripts/licenses/generate.mjs and scripts/licenses/check.mjs.
//
// The production closure is read from node_modules, not from `pnpm licenses`:
// walking package.json files gives the same answer on every pnpm version.
//
// pnpm installs only the platform builds of sharp, @next/swc, lightningcss and
// friends that fit this machine, so the walk alone would give a different list
// on a Mac than on Linux CI. Every build the lockfile records for a platform
// package is added as well (`platformVariants`), carrying the license of the
// build of the same family that is installed here, so the result is the same
// on every machine.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Workspace packages whose `dependencies` ship in the app. */
export const WORKSPACES = [".", "packages/actioneditor-core", "packages/actioneditor-ui"];

export function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function resolveFrom(fromDir, name) {
	let dir = fromDir;
	for (;;) {
		const candidate = path.join(dir, "node_modules", name);
		if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function licenseOf(pkg) {
	if (typeof pkg.license === "string") return pkg.license;
	if (pkg.license && typeof pkg.license.type === "string") return pkg.license.type;
	if (Array.isArray(pkg.licenses)) {
		const ids = pkg.licenses.map((l) => (typeof l === "string" ? l : l?.type)).filter(Boolean);
		if (ids.length) return ids.length === 1 ? ids[0] : `(${ids.join(" OR ")})`;
	}
	return "UNKNOWN";
}

/**
 * Every package reachable from the workspaces' `dependencies`,
 * `optionalDependencies` and non-optional `peerDependencies` (never
 * `devDependencies`), keyed "name@version". Workspace packages themselves
 * are not included: they are this repository's own source.
 */
export function productionClosure() {
	const found = new Map();
	const seenDirs = new Set();
	const workspaceDirs = new Set(WORKSPACES.map((w) => realpathSync(path.join(root, w))));
	const queue = [];
	/** Optional dependencies not installed here, by the id of the package that wants them. */
	const missing = new Map();
	const enqueueDeps = (dir, pkg) => {
		const optionalPeers = new Set(
			Object.entries(pkg.peerDependenciesMeta ?? {})
				.filter(([, m]) => m?.optional)
				.map(([n]) => n),
		);
		const names = new Set([
			...Object.keys(pkg.dependencies ?? {}),
			...Object.keys(pkg.optionalDependencies ?? {}),
			...Object.keys(pkg.peerDependencies ?? {}).filter((n) => !optionalPeers.has(n)),
		]);
		for (const name of names) {
			const at = resolveFrom(dir, name);
			if (at) queue.push(at);
			// An optional or platform dependency that is not installed here.
			else if (pkg.optionalDependencies?.[name] && pkg.name && pkg.version) {
				const id = `${pkg.name}@${pkg.version}`;
				missing.set(id, [...(missing.get(id) ?? []), name]);
			}
		}
	};
	for (const w of WORKSPACES) {
		const dir = path.join(root, w);
		enqueueDeps(dir, readJson(path.join(dir, "package.json")));
	}
	while (queue.length) {
		const dir = queue.pop();
		if (seenDirs.has(dir) || workspaceDirs.has(dir)) continue;
		seenDirs.add(dir);
		const pkg = readJson(path.join(dir, "package.json"));
		if (!pkg.name || !pkg.version) continue;
		const id = `${pkg.name}@${pkg.version}`;
		if (!found.has(id)) {
			const files = readdirSync(dir);
			const licenseFiles = files.filter((f) => /^(licen[sc]e|copying)([.\-_].*)?$/i.test(f)).sort();
			const noticeFiles = files.filter((f) => /^(notice|thirdpartynotices?|third-party-notices?)([.\-_].*)?$/i.test(f)).sort();
			found.set(id, {
				id,
				name: pkg.name,
				version: pkg.version,
				license: licenseOf(pkg),
				homepage: typeof pkg.homepage === "string" ? pkg.homepage : undefined,
				licenseTexts: licenseFiles.map((f) => ({ file: f, text: readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n").trim() })),
				noticeTexts: noticeFiles.map((f) => ({ file: f, text: readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n").trim() })),
			});
		}
		enqueueDeps(dir, pkg);
	}
	for (const variant of platformVariants(found, missing)) found.set(variant.id, variant);
	return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const PLATFORM_TOKEN =
	/(?<=[-/])(?:darwin|linux|linuxmusl|win32|freebsd|openbsd|netbsd|android|openharmony|sunos|aix|x64|arm64|arm|ia32|s390x|ppc64|riscv64|loong64|mips64el|gnu|musl|msvc|gnueabihf|eabi|wasm32|wasi|universal)(?=-|$)/g;

/** "@next/swc-linux-x64-gnu" and "@next/swc-darwin-arm64" are both family "@next/swc". */
export function platformFamily(name) {
	return name.replace(PLATFORM_TOKEN, "").replace(/-{2,}/g, "-").replace(/[-/]$/, "");
}

/**
 * The lockfile's view of platform builds: which packages carry `os`/`cpu`
 * (the `packages:` section) and each package's exact optional dependencies
 * (the `snapshots:` section, peer suffixes dropped).
 */
function readLockfile() {
	const lines = readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8").split("\n");
	const platform = new Set();
	const optional = new Map();
	let section = "";
	let key = null;
	let inOptional = false;
	const unquote = (s) => s.trim().replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
	for (const line of lines) {
		if (/^\S/.test(line)) {
			section = line.replace(/:.*$/, "");
			key = null;
			continue;
		}
		const entry = /^ {2}(\S.*):$/.exec(line);
		if (entry) {
			key = unquote(entry[1]).replace(/\(.*$/, "");
			inOptional = false;
			continue;
		}
		if (!key) continue;
		if (section === "packages" && /^ {4}(os|cpu): /.test(line)) platform.add(key);
		if (section === "snapshots") {
			if (/^ {4}\S/.test(line)) inOptional = /^ {4}optionalDependencies:$/.test(line);
			else if (inOptional) {
				const dep = /^ {6}(.+?): (.+)$/.exec(line);
				if (dep) {
					const deps = optional.get(key) ?? new Map();
					deps.set(unquote(dep[1]), unquote(dep[2]).replace(/\(.*$/, ""));
					optional.set(key, deps);
				}
			}
		}
	}
	return { platform, optional };
}

/**
 * Platform builds the lockfile records but this machine did not install, each
 * with the license and notice text of the installed build of its family. A
 * build whose family has no installed member here is left out, as before.
 */
function platformVariants(found, missing) {
	const { platform, optional } = readLockfile();
	const installedByFamily = new Map();
	for (const p of found.values()) {
		if (!platform.has(p.id)) continue;
		const family = platformFamily(p.name);
		if (!installedByFamily.has(family)) installedByFamily.set(family, p);
	}
	const added = new Map();
	const pending = [...missing.entries()];
	while (pending.length) {
		const [parentId, names] = pending.pop();
		const exact = optional.get(parentId);
		if (!exact) continue;
		for (const name of names) {
			const version = exact.get(name);
			const id = `${name}@${version}`;
			if (!version || !platform.has(id) || found.has(id) || added.has(id)) continue;
			const sibling = installedByFamily.get(platformFamily(name));
			if (!sibling) continue;
			added.set(id, {
				id,
				name,
				version,
				license: sibling.license,
				homepage: sibling.homepage,
				licenseTexts: sibling.licenseTexts,
				noticeTexts: sibling.noticeTexts,
			});
			const nested = optional.get(id);
			if (nested) pending.push([id, [...nested.keys()]]);
		}
	}
	// The lockfile walk is the same on every machine, but the sibling chosen
	// above is not: sort so the order of discovery never matters.
	return [...added.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * Evaluates an SPDX expression against a set of allowed ids. OR needs one
 * side allowed, AND needs both. "WITH" exceptions are judged by the license
 * before them.
 */
export function spdxAllowed(expr, allowed) {
	const tokens = String(expr).replace(/[()]/g, (m) => ` ${m} `).split(/\s+/).filter(Boolean);
	let i = 0;
	const parseAtom = () => {
		const t = tokens[i++];
		if (t === "(") {
			const v = parseOr();
			i++; // ")"
			return v;
		}
		let id = t;
		if (tokens[i] === "WITH") i += 2;
		id = id.replace(/\+$/, "");
		return allowed.has(id);
	};
	const parseAnd = () => {
		let v = parseAtom();
		while (tokens[i] === "AND") {
			i++;
			v = parseAtom() && v;
		}
		return v;
	};
	const parseOr = () => {
		let v = parseAnd();
		while (tokens[i] === "OR") {
			i++;
			v = parseAnd() || v;
		}
		return v;
	};
	try {
		return parseOr();
	} catch {
		return false;
	}
}

/** Paths tracked by git, relative to the repository root, with "/" separators. */
export async function trackedFiles(prefix) {
	const { execFileSync } = await import("node:child_process");
	return execFileSync("git", ["ls-files", "-z", "--", prefix], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter(Boolean);
}

/** Minimal glob: "**" crosses directories, "*" does not. */
export function globToRegExp(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			re += ".*";
			i++;
			if (glob[i + 1] === "/") i++;
		} else if (c === "*") re += "[^/]*";
		else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}
