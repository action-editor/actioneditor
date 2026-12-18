#!/usr/bin/env node
/**
 * What the server build is made of, by source file. why-in-server.mjs works
 * on the built chunks, where one chunk holds hundreds of files; this reads the
 * list the build itself writes (src/web/vite-server-report.ts):
 *
 *   SERVER_REPORT=/tmp/server.json pnpm build:start
 *   node scripts/tanstack/server-modules.mjs /tmp/server.json top 30
 *   node scripts/tanstack/server-modules.mjs /tmp/server.json why project-store.ts EditorInterface.tsx
 *
 * `top` lists the folders and packages that take the most room. `why` prints
 * the chain of imports that brings a file in: `->` a static import, `~>` a
 * dynamic one (`import()`). Sizes are before minifying. Packages from
 * node_modules are joined in at a later step and are not in this list: look
 * at `.output/server/_libs` for those.
 */
import { readFileSync } from "node:fs";

const [file, command, ...args] = process.argv.slice(2);
if (!file || !["top", "why"].includes(command)) {
	console.error("usage: server-modules.mjs <report.json> top [count] | why <part of a file name>...");
	process.exit(2);
}

const modules = JSON.parse(readFileSync(file, "utf8")).modules;
const ids = Object.keys(modules);
const root = `${process.cwd()}/`;
const short = (id) => id.replace(root, "").replace(/^.*\/node_modules\//, "npm:");
const mb = (bytes) => (bytes / 1048576).toFixed(2);

function group(id) {
	const name = short(id);
	if (name.startsWith("\0")) return name.slice(1).split(":").slice(0, 2).join(":");
	const parts = name.split("/");
	if (name.startsWith("npm:")) return parts.slice(0, parts[0].startsWith("npm:@") ? 2 : 1).join("/");
	return parts.slice(0, ["packages", "lib", "app"].includes(parts[0]) ? 2 : 1).join("/");
}

if (command === "top") {
	const sizes = new Map();
	for (const id of ids) sizes.set(group(id), (sizes.get(group(id)) ?? 0) + modules[id].size);
	const total = ids.reduce((sum, id) => sum + modules[id].size, 0);
	console.log(`${mb(total)} MB in ${ids.length} files`);
	for (const [name, size] of [...sizes].sort((a, b) => b[1] - a[1]).slice(0, Number(args[0]) || 30)) {
		console.log(`${mb(size).padStart(6)}  ${name}`);
	}
} else {
	// Breadth first from the files nothing imports (the entries), so each chain is a shortest one.
	const imported = new Set(ids.flatMap((id) => [...modules[id].imports, ...modules[id].dynamic]));
	const from = new Map(ids.filter((id) => !imported.has(id)).map((id) => [id, null]));
	const queue = [...from.keys()];
	while (queue.length) {
		const at = queue.shift();
		for (const [list, dynamic] of [
			[modules[at].imports, false],
			[modules[at].dynamic, true],
		]) {
			for (const to of list) {
				if (!modules[to] || from.has(to)) continue;
				from.set(to, { at, dynamic });
				queue.push(to);
			}
		}
	}
	for (const wanted of args) {
		const found = ids.filter((id) => short(id).includes(wanted)).sort((a, b) => modules[b].size - modules[a].size)[0];
		if (!found) {
			console.log(`${wanted}: not in the server build`);
			continue;
		}
		const chain = [];
		for (let at = found; at; at = from.get(at)?.at) chain.unshift(`${from.get(at)?.dynamic ? "~>" : "->"} ${short(at)}`);
		console.log(`${wanted} (${mb(modules[found].size)} MB):\n  ${chain.join("\n  ")}`);
	}
}
