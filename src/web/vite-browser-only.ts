/**
 * Code that only ever runs in a browser, left out of the server build.
 *
 * A bundler carries everything an import can reach. The editor, its engine
 * and the in-browser AI, video, 3D and document libraries are reached from
 * pages and from `lib/` files that both sides share, though the server never
 * calls into them: together they were most of the server's size, which
 * decides whether it fits a Workers-style host (10 MB compressed).
 *
 * In the server builds (every environment but `client`) this plugin answers:
 *
 * - `import()` of a file inside `packages/actioneditor-editor` or
 *   `packages/actioneditor-core`: the editor's own code is loaded this way
 *   from effects and click handlers, which a server never runs. Ordinary
 *   (static) imports of those packages are left alone, so what a page draws
 *   on the server is still there.
 * - any import of a package in `BROWSER_PACKAGES`: libraries that need a
 *   canvas, WebGPU, WebCodecs or a worker to do anything at all.
 *
 * with a module that holds no code. Loading one with `import()` fails with a
 * message that names it; a static import gets placeholders that can be
 * subclassed and read at module level (`class X extends Object3D`) and throw
 * the same message when called.
 *
 * One package is swapped for a file of this repository instead
 * (`SERVER_STAND_INS`): the server does run the code that imports it.
 *
 * The browser build and the dev server are untouched.
 */
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/** Folders whose files are browser code when loaded with `import()`. */
const BROWSER_FOLDERS = /\/packages\/actioneditor-(?:editor|core)\//;

/**
 * Packages no server code calls. Before adding one, search `app/api`,
 * `lib` and `integrations` for a server-side use: `exceljs`, `pdf-lib`,
 * `archiver`, `sharp` and `viem` are used by route handlers and are not
 * here, and neither is `pdfjs-dist`, which the pipeline planner loads on the
 * server to read a PDF source (lib/video-template/pdf-rag.ts).
 */
export const BROWSER_PACKAGES = [
	"@mlc-ai/web-llm",
	"three",
	"@pixiv/three-vrm",
	"mediabunny",
	"@mediabunny/aac-encoder",
	"@mediabunny/flac-encoder",
	"@mediabunny/mp3-encoder",
	"lottie-web",
	"@mediapipe/tasks-vision",
	"@huggingface/transformers",
	"onnxruntime-web",
	"@wllama/wllama",
];

/**
 * Packages the server build swaps for a file of this repository that does the
 * same work without what a Workers-style host forbids. `gearhash-jit` (inside
 * @huggingface/hub, which the server uploads to Hugging Face's Xet storage
 * with: integrations/huggingface/hub-send.ts) compiles WebAssembly as it runs.
 */
export const SERVER_STAND_INS: Record<string, string> = {
	"gearhash-jit": fileURLToPath(new URL("../../integrations/huggingface/gearhash-plain.ts", import.meta.url)),
};

const PREFIX = "\0browser-only:";

function isBrowserPackage(source: string): boolean {
	return BROWSER_PACKAGES.some((name) => source === name || source.startsWith(`${name}/`));
}

function message(name: string): string {
	return `${name} only runs in the browser: the server build leaves it out (src/web/vite-browser-only.ts)`;
}

/** What `import()` of browser code gets on the server: a refusal by name. */
function refusingModule(name: string): string {
	return `throw new Error(${JSON.stringify(message(name))});\nexport default undefined;\n`;
}

/**
 * What a static import of a browser package gets. CommonJS on purpose: any
 * name can then be imported from it without the bundler checking a list of
 * exports. Each name is a placeholder that can be extended, constructed at
 * module level and read from, and throws when called as a function.
 */
function placeholderModule(name: string): string {
	return `
const message = ${JSON.stringify(message(name))};
function placeholder() {
	function target() {}
	return new Proxy(target, {
		get(_, key) {
			if (key === "prototype") return target.prototype;
			if (key === "then" || typeof key === "symbol") return undefined;
			return placeholder();
		},
		apply() {
			throw new Error(message);
		},
		construct(_, _args, newTarget) {
			return Object.create(newTarget.prototype ?? Object.prototype);
		},
	});
}
module.exports = new Proxy(
	{},
	{
		get(_, key) {
			if (key === "__esModule") return true;
			if (key === "then" || typeof key === "symbol") return undefined;
			return placeholder();
		},
	},
);
`;
}

export function browserOnlyCode(): Plugin {
	return {
		name: "compat:browser-only-code",
		apply: "build",
		enforce: "pre",
		resolveId(source, importer, options) {
			if (this.environment.name === "client" || source.startsWith("\0")) return undefined;
			if (SERVER_STAND_INS[source]) return SERVER_STAND_INS[source];
			const dynamic = (options as { kind?: string }).kind === "dynamic-import";
			if (isBrowserPackage(source)) return `${PREFIX}${dynamic ? "refuse" : "placeholder"}:${source}`;
			if (!dynamic || !importer) return undefined;
			// The engine by its package name, or a file path (`@/…` is already
			// one by now). Worked out from the text alone: with `this.resolve`
			// here, the build (rolldown 1.x under Vite 8.3) dropped a function
			// other chunks still called (`assetUrl is not defined` at run time).
			let target = "";
			if (source === "@actioneditor/core" || source.startsWith("@actioneditor/core/")) {
				target = `/packages/actioneditor-core/src/${source.slice("@actioneditor/core/".length) || "index"}`;
			} else if (source.startsWith("/")) target = source;
			else if (source.startsWith(".")) target = resolvePath(dirname(importer.split("?")[0]), source);
			if (!BROWSER_FOLDERS.test(target)) return undefined;
			const name = target.split("?")[0].replace(/^.*\/packages\//, "packages/");
			return `${PREFIX}refuse:${name}`;
		},
		load(id) {
			if (!id.startsWith(PREFIX)) return undefined;
			const [kind, ...rest] = id.slice(PREFIX.length).split(":");
			const name = rest.join(":");
			return kind === "refuse" ? refusingModule(name) : placeholderModule(name);
		},
	};
}
