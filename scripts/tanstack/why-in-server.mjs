#!/usr/bin/env node
/**
 * Says why a file is in the built server: the chain of imports from the
 * server's entry down to the first chunk whose name contains the given text.
 * Run after a build (`pnpm build:start`).
 *
 *   node scripts/tanstack/why-in-server.mjs EditorInterface web-llm
 *
 * `→` is a static import, `⇢` a dynamic one (`import()`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(process.argv.includes("--dir") ? process.argv[process.argv.indexOf("--dir") + 1] : ".output/server");
const targets = process.argv.slice(2).filter((a, i, all) => a !== "--dir" && all[i - 1] !== "--dir");

const files = [];
(function walk(dir) {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path);
		else if (/\.m?js$/.test(name)) files.push(path);
	}
})(ROOT);

const edges = new Map();
for (const file of files) {
	const code = readFileSync(file, "utf8");
	const out = [];
	for (const m of code.matchAll(/(?:from\s*|import\s*)["'](\.[^"']+)["']/g)) {
		const to = resolve(dirname(file), m[1]);
		if (existsSync(to)) out.push({ to, dynamic: false });
	}
	for (const m of code.matchAll(/import\(\s*["'](\.[^"']+)["']\s*\)/g)) {
		const to = resolve(dirname(file), m[1]);
		if (existsSync(to)) out.push({ to, dynamic: true });
	}
	edges.set(file, out);
}

const entry = join(ROOT, "index.mjs");
for (const target of targets) {
	const seen = new Map([[entry, null]]);
	const queue = [entry];
	let found = null;
	while (queue.length && !found) {
		const at = queue.shift();
		for (const edge of edges.get(at) ?? []) {
			if (seen.has(edge.to)) continue;
			seen.set(edge.to, { from: at, dynamic: edge.dynamic });
			if (relative(ROOT, edge.to).includes(target)) {
				found = edge.to;
				break;
			}
			queue.push(edge.to);
		}
	}
	if (!found) {
		console.log(`${target}: not reached from the entry`);
		continue;
	}
	const chain = [];
	for (let at = found; at; at = seen.get(at)?.from) chain.unshift({ at, via: seen.get(at) });
	console.log(`${target}:`);
	for (const step of chain) console.log(`  ${step.via ? (step.via.dynamic ? "⇢" : "→") : " "} ${relative(ROOT, step.at)}`);
}
