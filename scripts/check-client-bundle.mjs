#!/usr/bin/env node
/**
 * Fails when a "use client" file can reach Node-only code (fs, child_process,
 * sharp, …) — the mistake that otherwise surfaces only when the site is built
 * (`pnpm build:start`, or the build HighLevel AI Studio runs after a push).
 *
 * `tsc` cannot see it, because the code type-checks fine; the browser just has
 * no `fs`. This bundles every client entry for the browser with esbuild (~2s)
 * and prints the import chain from the client file down to what broke.
 *
 *   node scripts/check-client-bundle.mjs [repo root]
 *
 * It follows the build's boundary: a "use server" module becomes network
 * stubs on the client (src/web/vite-use-server.ts). The modules of src/web
 * are bundled like any other file, so what those reach is checked too.
 */
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.resolve(process.argv[2] || process.cwd());

// Not part of the app: worker images, tests, tooling, build output.
const SKIP = new Set([
	"node_modules",
	".output",
	".output-desktop",
	".nitro",
	".artifact-vite",
	".artifact",
	".artifact-assets",
	"desktop",
	".git",
	".claude",
	"test",
	"public",
	"scripts",
	"supabase",
	"extension",
	"workers",
]);
const DIRECTIVE = (name) =>
	new RegExp(
		`^\\s*(\\/\\/[^\\n]*\\n|\\/\\*[\\s\\S]*?\\*\\/\\s*)*["']${name}["']`,
	);
const USE_CLIENT = DIRECTIVE("use client");
const USE_SERVER = DIRECTIVE("use server");
const head = (file) => fs.readFileSync(file, "utf8").slice(0, 2000);

const entries = [];
(function walk(dir) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(e.name)) continue;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p);
		else if (/\.(t|j)sx?$/.test(e.name) && USE_CLIENT.test(head(p)))
			entries.push(p);
	}
})(ROOT);

const nextBoundaries = {
	name: "next-boundaries",
	setup(b) {
		b.onLoad({ filter: /\.(t|j)sx?$/ }, (a) => {
			if (a.path.includes(`${path.sep}node_modules${path.sep}`)) return;
			const src = fs.readFileSync(a.path, "utf8");
			if (!USE_SERVER.test(src.slice(0, 2000))) return;
			const names = [
				...src.matchAll(
					/export\s+(?:async\s+)?(?:function\*?|const|let)\s+([A-Za-z_$][\w$]*)/g,
				),
			].map((m) => m[1]);
			return {
				contents:
					names.map((n) => `export const ${n} = () => {};`).join("\n") ||
					"export {};",
				loader: "js",
			};
		});
	},
};

const options = {
	entryPoints: entries,
	bundle: true,
	write: false,
	outdir: path.join(ROOT, ".check-client-bundle"),
	platform: "browser",
	format: "esm",
	splitting: true,
	target: "es2022",
	jsx: "automatic",
	alias: {
		"@": ROOT,
		// Its package.json names the browser build in a `browser` map beside an
		// `exports` map, which esbuild then does not apply (Vite, which builds the
		// site, does): without this the check would read its Node build.
		"@huggingface/hub": path.join(ROOT, "node_modules/@huggingface/hub/dist/browser/index.mjs"),
	},
	define: { "process.env.NODE_ENV": '"production"' },
	loader: Object.fromEntries(
		[
			".css",
			".svg",
			".png",
			".jpg",
			".gif",
			".webp",
			".woff",
			".woff2",
			".wasm",
		].map((x) => [x, "empty"]),
	),
	absWorkingDir: ROOT,
	logLevel: "silent",
};

const rel = (p) => path.relative(ROOT, path.resolve(ROOT, p));
// node_modules/.pnpm/sharp@0.35.4_…/node_modules/sharp/dist/x.mjs → "sharp (package)"
const pkg = (p) =>
	p.match(
		/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//,
	)?.[1];
const show = (p) => {
	const name = pkg(p);
	return name ? `${name} (package)` : rel(p);
};

// Second pass on failure: let the Node imports through as externals so esbuild
// can finish and report the graph, then walk it to show how each was reached.
async function chainsTo(badFiles) {
	const nodeOnly = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
	const r = await build({
		...options,
		metafile: true,
		plugins: [
			nextBoundaries,
			{
				name: "node-external",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (a) =>
						nodeOnly.has(a.path) ? { path: a.path, external: true } : undefined,
					);
				},
			},
		],
	}).catch(() => null);
	if (!r) return [];
	const graph = r.metafile.inputs;
	const out = [];
	for (const bad of badFiles) {
		const target = Object.keys(graph).find((k) => rel(k) === bad);
		if (!target) continue;
		const prev = new Map();
		const queue = entries.map((e) => path.relative(ROOT, e));
		for (const q of queue) prev.set(q, null);
		let found = null;
		while (queue.length && !found) {
			const cur = queue.shift();
			for (const imp of graph[cur]?.imports ?? []) {
				if (imp.external || prev.has(imp.path)) continue;
				prev.set(imp.path, cur);
				if (imp.path === target) {
					found = imp.path;
					break;
				}
				queue.push(imp.path);
			}
		}
		if (!found) continue;
		const chain = [];
		for (let n = found; n; n = prev.get(n)) chain.unshift(n);
		// Stop at the first package: past that point it is the package's business.
		const firstPkg = chain.findIndex((n) => pkg(n));
		out.push((firstPkg >= 0 ? chain.slice(0, firstPkg + 1) : chain).map(show));
	}
	return out;
}

try {
	await build({ ...options, plugins: [nextBoundaries] });
	console.log(
		`check-client-bundle: ok — ${entries.length} client entries reach no Node-only code.`,
	);
} catch (err) {
	const errors = err?.errors ?? [];
	if (!errors.length) {
		console.error(`check-client-bundle: could not run: ${err?.message ?? err}`);
		process.exit(2);
	}
	console.error(
		`check-client-bundle: ${errors.length} problem(s) — client code reaches modules the browser cannot load:\n`,
	);
	const where = new Map();
	for (const e of errors) {
		const at = e.location?.file ? show(e.location.file) : "?";
		const what = e.text.match(/"([^"]+)"/)?.[1] ?? e.text;
		if (!where.has(at)) where.set(at, new Set());
		where.get(at).add(what);
	}
	for (const [at, what] of where)
		console.error(`  ${at} imports ${[...what].join(", ")}`);
	const bad = [
		...new Set(
			errors
				.map((e) => e.location?.file && rel(e.location.file))
				.filter(Boolean),
		),
	];
	const chains = await chainsTo(bad);
	const seen = new Set();
	for (const c of chains) {
		const key = c.join(">");
		if (seen.has(key)) continue;
		seen.add(key);
		console.error("\n  reached through:");
		for (const [i, f] of c.entries()) console.error(`  ${"  ".repeat(i)}${f}`);
		if (seen.size >= 3) break;
	}
	console.error(
		'\nMove the Node-only import behind a server boundary (a route, a "use server" action, or a file the client does not import).',
	);
	process.exit(1);
}
