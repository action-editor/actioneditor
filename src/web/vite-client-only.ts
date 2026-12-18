/**
 * `dynamic(() => import("./x"), { ssr: false })` on the server.
 *
 * The component is only ever drawn in the browser, so the server has no use
 * for its code. A bundler follows the `import()` all the same and takes
 * everything behind it (the editor and the
 * in-browser AI, video and document libraries: most of the server's size,
 * which decides whether it fits a Workers-style host). In the server build
 * this plugin replaces the loader of every such call with one that loads
 * nothing; the browser build is left as written.
 */
import type { Plugin } from "vite";

const NOTHING = "() => Promise.resolve(() => null)";

/** The index just past the bracket that closes the one opened before `from`. */
function closing(code: string, from: number): number {
	let depth = 1;
	let quote = "";
	for (let i = from; i < code.length; i++) {
		const c = code[i];
		if (quote) {
			if (c === "\\") i++;
			else if (c === quote) quote = "";
			continue;
		}
		if (c === '"' || c === "'" || c === "`") quote = c;
		else if (c === "(" || c === "{" || c === "[") depth++;
		else if (c === ")" || c === "}" || c === "]") {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/** Where the first argument ends: the first comma that is not inside brackets. */
function firstComma(args: string): number {
	let depth = 0;
	let quote = "";
	for (let i = 0; i < args.length; i++) {
		const c = args[i];
		if (quote) {
			if (c === "\\") i++;
			else if (c === quote) quote = "";
			continue;
		}
		if (c === '"' || c === "'" || c === "`") quote = c;
		else if (c === "(" || c === "{" || c === "[") depth++;
		else if (c === ")" || c === "}" || c === "]") depth--;
		else if (c === "," && depth === 0) return i;
	}
	return -1;
}

export function dropClientOnlyImports(code: string): string | undefined {
	let out = "";
	let last = 0;
	const call = /\bdynamic\s*\(/g;
	for (let match = call.exec(code); match; match = call.exec(code)) {
		const open = match.index + match[0].length;
		const end = closing(code, open);
		if (end < 0) continue;
		const args = code.slice(open, end - 1);
		const comma = firstComma(args);
		if (comma < 0) continue;
		const loader = args.slice(0, comma);
		if (!loader.includes("import(") || !/\bssr\s*:\s*false\b/.test(args.slice(comma))) continue;
		out += code.slice(last, open) + NOTHING;
		last = open + comma;
		call.lastIndex = end;
	}
	return last === 0 ? undefined : out + code.slice(last);
}

export function clientOnlyImports(): Plugin {
	return {
		name: "compat:client-only-imports",
		enforce: "pre",
		transform(code, id) {
			if (this.environment.name === "client") return undefined;
			const file = id.split("?")[0];
			if (!/\.tsx?$/.test(file) || file.includes("/node_modules/")) return undefined;
			if (!code.includes("dynamic(") || !code.includes("ssr")) return undefined;
			const next = dropClientOnlyImports(code);
			return next === undefined ? undefined : { code: next, map: null };
		},
	};
}
