import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");

/**
 * A repo file's text, for a test that checks what the code says.
 *
 * A module too long for one file keeps its path as the entry and moves its code into a folder of
 * the same name beside it (stores/project-store.ts and stores/project-store/, editor/Preview.tsx
 * and editor/preview/). For such an entry this returns the entry followed by every file in that
 * folder it imports, directly or through another of them, in the order the entry names them, so a
 * test that looks for a line keeps finding it when the line moves into a part. A dynamic import()
 * is a separate chunk loaded later and does not count.
 */
export function readSource(rel: string): string {
	const entry = resolve(ROOT, rel);
	const text = readFileSync(entry, "utf8");
	const folder = partsFolder(entry);
	if (!folder) return text;
	const seen = new Set([entry]);
	const parts: string[] = [];
	let frontier = [entry];
	while (frontier.length) {
		const next: string[] = [];
		for (const file of frontier) {
			for (const target of staticImports(file)) {
				if (seen.has(target) || !target.startsWith(folder + sep)) continue;
				seen.add(target);
				parts.push(target);
				next.push(target);
			}
		}
		frontier = next;
	}
	return [text, ...parts.map((part) => readFileSync(part, "utf8"))].join("\n");
}

/** The folder beside `file` with its name, in any case: Preview.tsx has preview/. */
function partsFolder(file: string): string | null {
	const name = basename(file).replace(/\.(tsx?|mts)$/, "").toLowerCase();
	const dir = dirname(file);
	const hit = readdirSync(dir, { withFileTypes: true }).find((d) => d.isDirectory() && d.name.toLowerCase() === name);
	return hit ? join(dir, hit.name) : null;
}

/** The files a module's import and export declarations name by a relative path. */
function staticImports(file: string): string[] {
	const out: string[] = [];
	const source = readFileSync(file, "utf8");
	for (const m of source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']+)["']/gm)) {
		const target = resolveModule(join(dirname(file), m[1]));
		if (target) out.push(target);
	}
	return out;
}

function resolveModule(base: string): string | null {
	for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	return null;
}

