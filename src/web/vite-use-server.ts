/**
 * `"use server"` files on Vite.
 *
 * A file that starts with "use server" exports functions the browser can
 * call (the convention is Next.js's server actions): in the browser's copy
 * they are replaced with calls to the server. In the browser bundle each
 * exported async function becomes a call to POST /api/server-action
 * (src/routes/api/server-action.ts), which runs the real function. On the
 * server the file is left as it is.
 *
 * At cutover each of these functions becomes a `createServerFn` and the
 * plugin is deleted.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plugin } from "vite";

const VIRTUAL = "virtual:server-actions";
const RESOLVED = `\0${VIRTUAL}`;
const DIRECTIVE = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*["']use server["']/;
const SCAN = ["app", "components", "lib", "integrations", "src"];
const SKIP_DIRS = new Set(["node_modules", ".next", ".output", "generated"]);

function actionFiles(root: string): string[] {
	const found: string[] = [];
	const walk = (dir: string) => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (SKIP_DIRS.has(name)) continue;
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.tsx?$/.test(name) && DIRECTIVE.test(readFileSync(path, "utf8").slice(0, 4000))) found.push(path);
		}
	};
	for (const dir of SCAN) walk(join(root, dir));
	return found.sort();
}

/** The functions a "use server" file lets the browser call. */
function exportedActions(code: string): string[] {
	return [...code.matchAll(/^export\s+async\s+function\s+([A-Za-z0-9_$]+)/gm)].map((m) => m[1]);
}

export function useServerFiles(): Plugin {
	let root = process.cwd();
	return {
		name: "compat:use-server",
		enforce: "pre",
		configResolved(config) {
			root = config.root;
		},
		resolveId(id) {
			return id === VIRTUAL ? RESOLVED : undefined;
		},
		load(id) {
			if (id !== RESOLVED) return undefined;
			// Server only: every "use server" file, by its path from the repo root.
			const entries = actionFiles(root).map(
				(file) => `\t${JSON.stringify(relative(root, file))}: () => import(${JSON.stringify(file)}),`,
			);
			return `export const serverActionModules = {\n${entries.join("\n")}\n};\n`;
		},
		transform(code, id) {
			if (this.environment.name !== "client") return undefined;
			const file = id.split("?")[0];
			if (!/\.tsx?$/.test(file) || file.includes("/node_modules/")) return undefined;
			if (!DIRECTIVE.test(code.slice(0, 4000))) return undefined;
			const moduleId = relative(root, file);
			const stubs = exportedActions(code).map(
				(name) =>
					`export const ${name} = (...args) => callServerAction(${JSON.stringify(moduleId)}, ${JSON.stringify(name)}, args);`,
			);
			return {
				code: `import { callServerAction } from "@/src/web/server-actions.client";\n${stubs.join("\n")}\n`,
				map: null,
			};
		},
	};
}
