import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { PUBLIC_ENV_GLOBAL } from "./lib/env/public-env";
import { vendoredWasm } from "./lib/build/vite-vendored-wasm";
import { browserOnlyCode } from "./src/web/vite-browser-only";
import { clientOnlyImports } from "./src/web/vite-client-only";
import { serverReport } from "./src/web/vite-server-report";
import { useServerFiles } from "./src/web/vite-use-server";

/**
 * The app on TanStack Start: `pnpm dev` serves
 * it on port 3000 and `pnpm build` builds it into .output/.
 */

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const YEAR = "public, max-age=31536000, immutable";

/**
 * Cache and cross-origin headers of the files under public/ that the editor
 * loads into workers and in-browser AI. (A page's own headers are in
 * src/site-rules.ts.)
 */
const STATIC_HEADERS: Record<string, Record<string, string>> = {
	"/pdfjs-dist/**": { "Cache-Control": YEAR, "Cross-Origin-Resource-Policy": "same-origin" },
	"/lib/ffmpeg/**": { "Cache-Control": YEAR, "Cross-Origin-Resource-Policy": "same-origin" },
	// cross-origin: module workers are often loaded from blob: URLs, and those
	// workers must still fetch and import this build. same-origin blocked a
	// tokenizer preload from a blob: worker and hung its load.
	"/lib/transformers/**": { "Cache-Control": YEAR, "Cross-Origin-Resource-Policy": "cross-origin" },
	"/wllama/**": { "Cache-Control": YEAR, "Cross-Origin-Resource-Policy": "same-origin" },
	"/avatars/**": { "Cache-Control": YEAR },
	"/cfs-web/**": { "Cache-Control": "public, max-age=3600", "Cross-Origin-Resource-Policy": "same-origin" },
	// The Supabase Realtime heartbeat worker, served from our own origin so it
	// passes the content policy inside the HighLevel frame.
	"/shared/**": { "Cache-Control": "public, max-age=0, must-revalidate" },
};

/**
 * Files of the repository that server code reads while it runs
 * (lib/build/repo-files.ts). A bundler only carries what is imported, and a
 * Workers-style host has no disk at all, so these are built into the server
 * as text: `virtual:repo-files`, which src/server.ts hands to the reader at
 * start. A folder is taken whole. A path that is not there (a generated file
 * before its build step) is skipped.
 */
const RUNTIME_FILES = [
	"LICENSE",
	"THIRD-PARTY-LICENSES.txt",
	"third-party/assets.json",
	// The MCP skill pages (lib/mcp/markdown-loader.ts).
	"docs/mcp",
	// The plugin guide at /plugins/docs (lib/desktop/plugin-docs-page.ts).
	"docs/PLUGINS.md",
	// The developer documentation at /developers (lib/developers/page.ts).
	"docs/developers",
	// What worker boxes pull from /api/worker/runtime, as built by
	// scripts/build-worker-runtime-pack.ts (lib/fleet/worker-runtime-pack.ts).
	"lib/fleet/generated",
	"scripts/summer-holiday-template.json",
];

function repoFiles(root: string): Plugin {
	const id = "virtual:repo-files";
	return {
		name: "repo-files",
		resolveId: (source) => (source === id ? `\0${id}` : undefined),
		load(loaded) {
			if (loaded !== `\0${id}`) return undefined;
			const files: Record<string, string> = {};
			const take = (relative: string) => {
				const full = join(root, relative);
				if (!existsSync(full)) return;
				if (statSync(full).isDirectory()) {
					for (const name of readdirSync(full).sort()) take(`${relative}/${name}`);
					return;
				}
				this.addWatchFile(full);
				files[relative] = readFileSync(full, "utf8");
			};
			for (const entry of RUNTIME_FILES) take(entry);
			return `export default ${JSON.stringify(files)};`;
		},
	};
}

/**
 * A Workers-style host takes a server of at most 10 MB compressed, so its
 * build is minified (about a quarter smaller compressed). The Node build is
 * left readable: its size is not limited, and its stack traces name things.
 * `SERVER_MINIFY=1` or `=0` decides it for any host.
 */
const SIZE_LIMITED_HOST = /cloudflare/.test(process.env.NITRO_PRESET ?? "") || process.env.VIBE_SANDBOX === "1";

/**
 * Only in a build for a Workers-style host (SIZE_LIMITED_HOST). There the
 * collage is drawn by WebAssembly (lib/ai-content/collage-wasm.ts): photon's
 * `edge-light` entry imports its .wasm as a module, which that runtime needs,
 * and sharp, a native module that cannot load there, is left out.
 */
const workersAliases = () => [
	{ find: /^@cf-wasm\/photon$/, replacement: "@cf-wasm/photon/edge-light" },
	{ find: /^sharp$/, replacement: at("./lib/build/empty-module.ts") },
	// The MCP SDK's client (lib/tool-servers) uses pkce-challenge, which exports
	// only a browser and a Node build, so a workerd build cannot resolve it. Its
	// browser build is the one for Workers: Web Crypto on globalThis.crypto.
	{ find: /^pkce-challenge$/, replacement: pkceChallengeBrowserBuild() },
];

/** pkce-challenge's browser build, found the way the MCP SDK finds the package. */
function pkceChallengeBrowserBuild(): string {
	const fromRoot = createRequire(at("./package.json"));
	const sdk = fromRoot.resolve("@modelcontextprotocol/sdk/client/auth.js");
	return join(dirname(createRequire(sdk).resolve("pkce-challenge")), "index.browser.js");
}

/**
 * A build that must not replace `.output/` names folders of its own:
 * `START_OUTPUT_DIR` (the finished server) and `START_BUILD_DIR` (Nitro's
 * working files), both relative to the repo root. The desktop app's bundled
 * copy does (scripts/desktop/build-web.mjs → `.output-desktop`). Unset, Nitro
 * keeps its own places.
 */
const OUTPUT_DIRS = process.env.START_OUTPUT_DIR
	? {
			output: { dir: at(`./${process.env.START_OUTPUT_DIR}`) },
			buildDir: at(`./${process.env.START_BUILD_DIR || `${process.env.START_OUTPUT_DIR}-work`}`),
		}
	: {};

const exact = (name: string) => new RegExp(`^${name.replace(/[/.-]/g, "\\$&")}$`);

/**
 * The plugins that are this app's own. A host that supplies the framework's
 * plugins itself (HighLevel AI Studio's Vite wrapper, see
 * scripts/tanstack/ai-studio-export.mjs) takes these and adds its own.
 */
export const appPlugins = (): Plugin[] => [
	useServerFiles(),
	clientOnlyImports(),
	browserOnlyCode(),
	serverReport(),
	repoFiles(at("./")),
	// onnxruntime-web's wasm is served from public/lib/ort-asyncify, not emitted again.
	vendoredWasm(),
	...(process.env.AE_RUNTIME_PUBLIC_ENV === "1" ? [publicEnvGuard()] : []),
];

/** Nitro settings every host shares: the headers of the files under public/. */
export const nitroOptions = {
	routeRules: Object.fromEntries(Object.entries(STATIC_HEADERS).map(([path, headers]) => [path, { headers }])),
};

/**
 * With `AE_RUNTIME_PUBLIC_ENV=1`, browser code reads the page's global for
 * `process.env`. The root document sets it before the app's scripts run; a
 * chunk that reads it also makes sure it exists, so code loaded where no
 * document set it (a worker, an embed) reads undefined values, not an error.
 */
function publicEnvGuard(): Plugin {
	const marker = `globalThis.${PUBLIC_ENV_GLOBAL}`;
	return {
		name: "ae:public-env-guard",
		applyToEnvironment: (environment) => environment.name === "client",
		renderChunk(code) {
			if (!code.includes(marker)) return null;
			return { code: `${marker}||(${marker}={});\n${code}`, map: null };
		},
	};
}

export default defineConfig(({ mode }) => {
	// Server code reads process.env at run time. Vite does not put .env.local
	// there by itself; a host (Vercel) sets real variables, which win.
	const fileEnv = loadEnv(mode, process.cwd(), "");
	for (const [key, value] of Object.entries(fileEnv)) {
		if (process.env[key] === undefined) process.env[key] = value;
	}

	// lib/storage/asset-url.ts cache-busts public/ files with this.
	process.env.PUBLIC_ASSET_VERSION ||=
		process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || String(Date.now());

	// Browser code reads `process.env.PUBLIC_*`: each is written into the
	// bundle. Any other `process.env.X` in the browser is undefined, as before.
	const builtPublic: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("PUBLIC_") && value !== undefined) builtPublic[key] = value;
	}
	const publicEnv: Record<string, string> = { "process.env": "{}" };
	for (const [key, value] of Object.entries(builtPublic)) publicEnv[`process.env.${key}`] = JSON.stringify(value);
	// A host whose settings reach the server but not the build (HighLevel AI
	// Studio's secrets): the browser reads them from the page instead
	// (lib/env/public-env.ts), and the server starts from what the build saw.
	const runtimePublicEnv = process.env.AE_RUNTIME_PUBLIC_ENV === "1";
	const clientDefine = runtimePublicEnv ? { "process.env": `globalThis.${PUBLIC_ENV_GLOBAL}` } : publicEnv;

	return {
		server: { port: 3000, strictPort: true },
		resolve: {
			alias: [
				// `@/…` is the repo root, from any file (the workspace packages
				// under packages/ have tsconfigs of their own that do not say so).
				{ find: /^@\//, replacement: `${at("./")}` },
				// unzipper (under exceljs) requires the S3 SDK in a helper nothing
				// here calls. It is an optional peer we do not install.
				{ find: exact("@aws-sdk/client-s3"), replacement: at("./lib/build/empty-module.ts") },
				...(SIZE_LIMITED_HOST ? workersAliases() : []),
			],
		},
		// Tailwind runs as a Vite plugin. postcss.config.mjs names its
		// plugins as strings, which Vite cannot load.
		css: { postcss: { plugins: [] } },
		define: runtimePublicEnv ? { __AE_BUILT_PUBLIC_ENV__: JSON.stringify(builtPublic) } : {},
		environments: {
			client: { define: clientDefine },
		},
		// Worker bundles take plugins from here, not from `plugins` below. The
		// four workers that run onnxruntime-web are where its wasm would be emitted.
		worker: { plugins: () => [vendoredWasm()] },
		plugins: [
			...appPlugins(),
			tailwindcss(),
			tanstackStart(),
			nitro({
				minify: process.env.SERVER_MINIFY ? process.env.SERVER_MINIFY === "1" : SIZE_LIMITED_HOST,
				...nitroOptions,
				...OUTPUT_DIRS,
			}),
			viteReact(),
		],
	};
});
