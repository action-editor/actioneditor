/**
 * Bundle files in a local directory (lib/source/store/bundle-files.ts
 * BundleStorage): for the rebuild's proof and for a rebuild from a copy of
 * the bucket. `<root>/derived/{canonical id}/...`, the bucket's layout. A
 * write goes to a temporary name and is renamed into place, so a file is
 * either whole or absent; a temporary name is never listed.
 */

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { BundleStorage, StoredObject } from "../../lib/source/store/bundle-files";

const TEMP = /\.tmp-\d+-\d+$/;

const missing = (e: unknown) => (e as { code?: unknown })?.code === "ENOENT";

export function dirBundleStorage(root: string): BundleStorage {
	const base = resolve(root);
	let n = 0;
	const full = (path: string) => {
		const p = resolve(base, path);
		const rel = relative(base, p);
		if (rel.startsWith("..") || rel === "" || resolve(base, rel) !== p) throw new Error(`${path} is outside ${base}`);
		return p;
	};
	const entries = async (folder: string) => {
		try {
			return await readdir(full(folder), { withFileTypes: true });
		} catch (e) {
			if (missing(e)) return [];
			throw e;
		}
	};
	return {
		async get(path) {
			try {
				return new Uint8Array(await readFile(full(path)));
			} catch (e) {
				if (missing(e)) return null;
				throw e;
			}
		},
		async put(path, body) {
			const p = full(path);
			await mkdir(dirname(p), { recursive: true });
			n += 1;
			const temp = `${p}.tmp-${process.pid}-${n}`;
			await writeFile(temp, body);
			await rename(temp, p);
		},
		async list(folder) {
			const out: StoredObject[] = [];
			for (const e of await entries(folder)) {
				if (!e.isFile() || TEMP.test(e.name)) continue;
				const path = `${folder.replace(/\/+$/, "")}/${e.name}`;
				out.push({ path, at: (await stat(join(base, path))).mtimeMs });
			}
			return out.sort((a, b) => (a.path < b.path ? -1 : 1));
		},
		async folders(folder) {
			return (await entries(folder))
				.filter((e) => e.isDirectory())
				.map((e) => e.name)
				.sort();
		},
		async remove(paths) {
			for (const p of paths) await rm(full(p), { force: true });
		},
	};
}
