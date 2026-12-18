/**
 * Files of this repository that server code reads while it runs (the licence
 * texts, the MCP skill pages, the worker runtime pack, each site's own front
 * page).
 *
 * A server that has a disk with the repository on it reads them from there.
 * One that has no disk (a Workers-style host: its code is one bundle and
 * `fs` finds nothing) is given the same files at start, built into the
 * bundle (`virtual:repo-files` in vite.config.mts, handed over by
 * src/server.ts). A file the bundle carries wins, so both kinds of server
 * answer with what was built.
 *
 * Paths are relative to the repository root, with forward slashes, and each
 * one has to be listed in `RUNTIME_FILES` in vite.config.mts to be in a bundle.
 *
 * A bundler cannot see which file a path known only at run time names, so
 * the build carries the files as text (RUNTIME_FILES in vite.config.mts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type RepoFiles = Record<string, string>;

const KEY = "__ae_repo_files__";

function bundled(): RepoFiles | undefined {
	return (globalThis as unknown as Record<string, RepoFiles | undefined>)[KEY];
}

/** Called once at server start with the files built into the bundle. */
export function provideRepoFiles(files: RepoFiles): void {
	(globalThis as unknown as Record<string, RepoFiles>)[KEY] = files;
}

export function repoFileExists(relativePath: string, root = process.cwd()): boolean {
	if (bundled()?.[relativePath] !== undefined) return true;
	try {
		return existsSync(join(root, relativePath));
	} catch {
		return false;
	}
}

export function readRepoFile(relativePath: string, root = process.cwd()): string {
	const built = bundled()?.[relativePath];
	if (built !== undefined) return built;
	return readFileSync(join(root, relativePath), "utf8");
}
