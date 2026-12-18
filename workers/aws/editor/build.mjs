#!/usr/bin/env node
/**
 * Bundles the AWS editor server (workers/aws/editor/server.ts) into one CommonJS file,
 * workers/aws/editor/dist/server.cjs. The desktop app's main-process modules come in
 * unchanged: `electron` resolves to workers/aws/editor/electron-shim.ts, and the
 * desktop's hardware module to workers/aws/editor/hardware.ts (nvidia-smi instead of
 * Chrome's GPU info).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");

const swap = {
	name: "ae-editor-swaps",
	setup(b) {
		b.onResolve({ filter: /^electron$/ }, () => ({ path: path.join(HERE, "electron-shim.ts") }));
		b.onResolve({ filter: /(^|\/)hardware$/ }, (args) => {
			const target = path.resolve(args.resolveDir, args.path);
			if (target === path.join(ROOT, "desktop/src/native/hardware")) return { path: path.join(HERE, "hardware.ts") };
			return undefined;
		});
	},
};

await build({
	entryPoints: [path.join(HERE, "server.ts")],
	outfile: path.join(HERE, "dist/server.cjs"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	sourcemap: true,
	logLevel: "info",
	plugins: [swap],
	alias: { "@": ROOT },
});
