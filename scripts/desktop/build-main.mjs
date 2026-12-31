#!/usr/bin/env node
/**
 * Bundles the desktop app's own code (desktop/src) into desktop/dist: the
 * main process and the preload script, each one CommonJS file. Electron is
 * left as a require; everything else is small and inlined.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const common = {
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	// own-file-read is the site server's: lib/util/url-bytes.ts loads it only for
	// the site's own file addresses, which the app never reads that way
	// (desktop/src/bridge.ts calls readUrlBytes alone). Bundled, it brings in
	// most of the site's server and the build fails.
	external: ["electron", "@/lib/storage/own-file-read"],
	sourcemap: true,
	logLevel: "info",
	// Local AI's node pack ships inside the app as text (desktop/src/comfy-pack.ts).
	loader: { ".py": "text", ".txt": "text" },
};

await build({
	...common,
	entryPoints: [path.join(ROOT, "desktop/src/main.ts")],
	outfile: path.join(ROOT, "desktop/dist/main.cjs"),
	// Box modules the main process reuses (Local AI runs the boxes' locked
	// workflows, desktop/src/comfy.ts) are ES modules that read import.meta.url;
	// CommonJS has no such thing, so the bundle's own address stands in (none of
	// them reads its folder in the app: comfy-runtime.mjs is given its graphs).
	define: {
		"import.meta.url": "__importMetaUrl",
		// The site this build signs in to until a person names another (lib/desktop/site-choice.ts).
		"process.env.AE_DESKTOP_DEFAULT_SITE": JSON.stringify(process.env.AE_DESKTOP_DEFAULT_SITE ?? ""),
	},
	// The box helpers the job host runs (desktop/src/comfy-jobs-host.ts) import
	// onnxruntime-node; the app has no native runtime, so they get
	// onnxruntime-web's WebAssembly build (desktop/src/ort-node-shim.ts), whose
	// two runtime files are copied to dist/ort below.
	alias: {
		"onnxruntime-node": path.join(ROOT, "desktop/src/ort-node-shim.ts"),
		"onnxruntime-web": path.join(ROOT, "node_modules/onnxruntime-web/dist/ort.node.min.js"),
	},
	banner: { js: 'const __importMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
	// Main only: the preload runs sandboxed, where require("node:url") fails
	// and the page would get no bridge at all.
});
const ortDir = path.join(ROOT, "desktop/dist/ort");
mkdirSync(ortDir, { recursive: true });
for (const name of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"]) {
	copyFileSync(path.join(ROOT, "node_modules/onnxruntime-web/dist", name), path.join(ortDir, name));
}
// The job host's helpers (desktop/src/comfy-jobs-host.ts): ffprobe's stand-in,
// run by Electron as Node, and the one ambient bed the boxes ship themselves.
copyFileSync(path.join(ROOT, "lib/desktop/node/ffprobe-lite.cjs"), path.join(ROOT, "desktop/dist/ffprobe-lite.cjs"));
mkdirSync(path.join(ROOT, "desktop/dist/beds"), { recursive: true });
copyFileSync(path.join(ROOT, "workers/ai-image-video/assets/ambient-beds/waves.ogg"), path.join(ROOT, "desktop/dist/beds/waves.ogg"));
await build({
	...common,
	entryPoints: [path.join(ROOT, "desktop/src/preload.ts")],
	outfile: path.join(ROOT, "desktop/dist/preload.cjs"),
});
