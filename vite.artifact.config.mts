import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import viteReact from "@vitejs/plugin-react";
import { type ConfigEnv, defineConfig, type UserConfig } from "vite";
import webConfig, { appPlugins } from "./vite.config.mts";

/**
 * The browser build of the editor published as a Claude artifact
 * (scripts/artifact/build.mjs runs it; src/artifact/main.tsx is what it
 * builds). Browser code only: no TanStack Start, no Nitro, no server.
 *
 * It takes the web app's aliases, public variables and worker settings from
 * vite.config.mts, so the editor is compiled the same way in both, and
 * differs where an artifact does:
 *
 * - `base: "./"`. An artifact is served from a folder that changes with each
 *   version (/_f/<version>/), so every address between the built files is
 *   relative to the file that names it.
 * - Files go under ae/ in one folder, and public/ is not copied: build.mjs
 *   takes what the editor loads from it and leaves the rest out.
 * - Few files. An artifact holds at most 512, public/ files included, so
 *   small chunks are gathered into larger ones and the CSS is one file.
 */

if (process.env.AE_ARTIFACT !== "1" || process.env.PUBLIC_DESKTOP !== "1") {
	// vite.config.mts reads .env.local into the build. build.mjs blanks every
	// key first, since an artifact is handed to the public.
	throw new Error("vite.artifact.config.mts is run by scripts/artifact/build.mjs");
}

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** A source file this large (a whole library in one file) keeps a chunk of its own, loaded when first used. */
const BIG_MODULE = 200_000;
/** Gathered chunks are cut at about this size: well under the artifact's 16 MB for one text file. */
const MAX_CHUNK = 3_000_000;

export default defineConfig(async (env: ConfigEnv): Promise<UserConfig> => {
	const web = await (webConfig as (env: ConfigEnv) => UserConfig | Promise<UserConfig>)(env);
	return {
		root: at("./"),
		base: "./",
		// Nothing from an env file: what the browser gets is in `define`, from build.mjs's own variables.
		envDir: false,
		publicDir: false,
		resolve: web.resolve,
		css: web.css,
		environments: web.environments,
		worker: web.worker,
		plugins: [...appPlugins(), tailwindcss(), viteReact()],
		build: {
			outDir: process.env.AE_ARTIFACT_VITE_OUT || ".artifact-vite",
			emptyOutDir: true,
			assetsDir: "ae",
			manifest: true,
			sourcemap: false,
			cssCodeSplit: false,
			copyPublicDir: false,
			modulePreload: { polyfill: false },
			chunkSizeWarningLimit: MAX_CHUNK / 1000,
			rollupOptions: {
				input: at("./src/artifact/main.tsx"),
				output: {
					// Gathering puts files that load each other into different
					// chunks, in both directions. Without this a chunk could run
					// before the one holding what it needs ("n is not a function"
					// on React itself, the first time this was tried).
					strictExecutionOrder: true,
					codeSplitting: {
						groups: [
							{
								name: "shared",
								minShareCount: 2,
								maxModuleSize: BIG_MODULE,
								maxSize: MAX_CHUNK,
							},
						],
					},
				},
			},
		},
	};
});
