#!/usr/bin/env node
/**
 * Bundles the Space's direct mode (main.ts and the lib/node-link and
 * lib/agent-bridge code it uses) into workers/browser-editor-space/dist/node-direct.mjs,
 * which the Dockerfile copies to /app. playwright stays outside: the image has it.
 *
 *   node workers/browser-editor-space/node-direct/build.mjs
 *
 * esbuild comes from the repository's node_modules, or from ESBUILD_PATH (its
 * lib/main.js) where there is no install, as in the image workflow.
 */
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.resolve(here, "..", "dist", "node-direct.mjs");
mkdirSync(path.dirname(outfile), { recursive: true });

const { build } = process.env.ESBUILD_PATH ? await import(pathToFileURL(process.env.ESBUILD_PATH).href) : await import("esbuild");

await build({
	entryPoints: [path.join(here, "main.ts")],
	outfile,
	bundle: true,
	platform: "node",
	target: "node20",
	format: "esm",
	// @huggingface/hub (bucket uploads) is installed in the image beside the bundle (Dockerfile).
	external: ["playwright", "@playwright/test", "@huggingface/hub"],
	banner: { js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);' },
	legalComments: "none",
	logLevel: "warning",
});
console.log(`node-direct: ${outfile} (${Math.round(statSync(outfile).size / 1024)} KB)`);
