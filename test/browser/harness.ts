import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { OutputFile } from "esbuild";
import { browserBundleAlias } from "../../scripts/browser-bundle-alias.mjs";

/**
 * A secure origin for browser tests, served by request interception.
 *
 * `about:blank` is not a secure context in Chrome, and WebGPU (like most
 * powerful APIs) is gated on one — `navigator.gpu` is simply absent there, which
 * looks exactly like "this machine has no GPU". Tests therefore run against an
 * https origin that is fulfilled locally, so there is no network dependency.
 */
export const HARNESS_ORIGIN = "https://harness.test";

const BLANK_HTML =
	'<!doctype html><html><head><meta charset="utf-8"><title>browser test harness</title></head><body></body></html>';

/** Navigates `page` to the intercepted secure harness origin. */
export async function gotoHarness(page: Page): Promise<void> {
	await page.route(`${HARNESS_ORIGIN}/**`, (route) =>
		route.fulfill({ status: 200, contentType: "text/html", body: BLANK_HTML }),
	);
	await page.goto(`${HARNESS_ORIGIN}/`, { waitUntil: "domcontentloaded" });
}

const ROOT = path.join(import.meta.dirname, "..", "..");

/**
 * A spec's esbuild `alias`: how the app's own import names are found, as the
 * TanStack Start build finds them (vite.config.mts). The list is shared with
 * the client-bundle check (scripts/browser-bundle-alias.mjs): a name missing
 * from it fails the bundle, and with the bundle every test in the spec.
 */
export function specAlias(): Record<string, string> {
	return browserBundleAlias(ROOT);
}

/**
 * Spread into a spec's esbuild options: {@link specAlias}, and JSX compiled
 * as Vite compiles it.
 */
export function specResolve(): { alias: Record<string, string>; jsx: "automatic" } {
	return {
		alias: specAlias(),
		// As Vite compiles JSX, said outright: the modules in src/web do not
		// import React, and compiled to React.createElement they fail ("React is
		// not defined").
		jsx: "automatic",
	};
}

/**
 * Spread into a spec's esbuild options: names the bundle (a `write: false`
 * build needs a name to give its source map a file of its own; nothing is
 * written) and puts the map beside the code instead of inside it.
 */
export function specBundleOutput(name: string): {
	outfile: string;
	sourcemap: "linked";
} {
	return { outfile: path.join(import.meta.dirname, `${name}.js`), sourcemap: "linked" };
}

/**
 * A spec's bundle, and its source map served beside it.
 *
 * As bytes, which are not in the heap: a worker keeps the bundle of every spec
 * it has run, and as text (two bytes a character, for the app's languages in
 * it) some forty of them came to Node's 4 GB and ended the worker in the
 * middle of a test.
 */
export interface SpecBundle {
	file: string;
	code: Buffer;
	map: Buffer | null;
}

const bytes = ({ contents }: OutputFile): Buffer => Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength);

/**
 * The bundle in a spec's build result, built with {@link specBundleOutput}.
 *
 * Bundles used to carry their source map inline and go to the page as
 * `addScriptTag({ content })`: the whole text in one protocol message, and the
 * map is about twice the code. inspector-graphic reached 108 MB that way (32 MB
 * of code) and its page closed while the script loaded, as a page does past
 * about 105 MB. An inline map is refused here so that one cannot creep back.
 */
export function specBundle(outputFiles: OutputFile[] | undefined): SpecBundle {
	const code = outputFiles?.find((f) => f.path.endsWith(".js"));
	if (!code) {
		throw new Error("The build gave no .js file: spread specBundleOutput(name) into its options.");
	}
	const file = path.basename(code.path);
	const text = bytes(code);
	const inline = "//# sourceMappingURL=data:";
	const mapComment = text.lastIndexOf("//# sourceMappingURL=");
	if (mapComment >= 0 && text.toString("latin1", mapComment, mapComment + inline.length) === inline) {
		throw new Error(`${file} carries its source map inline: build it with specBundleOutput(name).`);
	}
	const map = outputFiles?.find((f) => f.path === `${code.path}.map`);
	return { file, code: text, map: map ? bytes(map) : null };
}

/**
 * Loads a spec's bundle by URL from the harness origin, after {@link gotoHarness}.
 *
 * Only the code goes to the page. A stack in it names
 * `https://harness.test/specs/<file>` with a line and column, and DevTools (a
 * headed or `PWDEBUG=1` run) fetches the map from beside it. The route is added
 * on every call: a later {@link gotoHarness} on the same page puts its
 * catch-all in front of the earlier one.
 */
export async function addSpecBundle(page: Page, bundle: SpecBundle): Promise<void> {
	const url = `${HARNESS_ORIGIN}/specs/${bundle.file}`;
	await page.route(`${url}*`, (route) => {
		if (!route.request().url().endsWith(".map")) {
			return route.fulfill({ status: 200, contentType: "text/javascript", body: bundle.code });
		}
		if (bundle.map === null) return route.fulfill({ status: 404, body: "no source map" });
		return route.fulfill({ status: 200, contentType: "application/json", body: bundle.map });
	});
	await page.addScriptTag({ url });
}

/** The app's own stylesheet, for a page whose layout matters to its test. */
export async function appCss(): Promise<string> {
	const require = createRequire(import.meta.url);
	const tailwind = require("@tailwindcss/postcss");
	const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	return (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
}

const CONTENT_TYPES: Record<string, string> = {
	".js": "text/javascript",
	".mjs": "text/javascript",
	".wasm": "application/wasm",
	".tflite": "application/octet-stream",
	".json": "application/json",
};

/**
 * Serves the repo's `public/` tree at the harness origin, for code that fetches
 * self-hosted model assets by root-relative path (MediaPipe WASM + `.tflite`,
 * ORT WASM, and so on).
 *
 * Register *after* {@link gotoHarness} so this route wins: Playwright matches
 * routes in reverse registration order, so the harness catch-all would otherwise
 * answer every asset request with the blank HTML page. MediaPipe's failure mode
 * when that happens is an opaque "ModuleFactory not set".
 */
export async function servePublicAssets(
	page: Page,
	prefix: string,
): Promise<void> {
	const publicDir = path.join(import.meta.dirname, "..", "..", "public");

	await page.route(`${HARNESS_ORIGIN}${prefix}/**`, async (route) => {
		const requested = new URL(route.request().url()).pathname;
		// Resolve and confirm the result stays inside public/, so a traversal in a
		// model path can't read the rest of the checkout.
		const resolved = path.resolve(publicDir, `.${requested}`);
		if (!resolved.startsWith(publicDir + path.sep)) {
			return route.fulfill({ status: 403, body: "outside public/" });
		}

		try {
			const body = await readFile(resolved);
			await route.fulfill({
				status: 200,
				contentType:
					CONTENT_TYPES[path.extname(resolved)] ?? "application/octet-stream",
				body,
			});
		} catch {
			await route.fulfill({ status: 404, body: `not vendored: ${requested}` });
		}
	});
}

/**
 * `requestAdapter()` races Chrome's GPU process startup on a cold launch and
 * returns null surprisingly often (measured 4 of 6 runs on macOS) before
 * settling. Retrying briefly makes the probe reliable; a machine with genuinely
 * no GPU still returns null after every attempt, so real failures are unmasked.
 */
export const ADAPTER_ATTEMPTS = 12;
export const ADAPTER_RETRY_MS = 250;

/**
 * Adapters that are CPU implementations rather than a real GPU.
 *
 * Headless Chrome falls back to SwiftShader, which reports vendor "google". A
 * software adapter still runs WebGPU correctly, so it is fine as a smoke test,
 * but it proves nothing about the hardware path the Salad worker relies on.
 */
export function isSoftwareAdapter(info: {
	vendor: string | null;
	architecture: string | null;
	description: string | null;
}): boolean {
	const haystack = [info.vendor, info.architecture, info.description]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	if (!haystack) return false;
	return (
		/swiftshader|lavapipe|llvmpipe|basic render|software/.test(haystack) ||
		info.vendor?.toLowerCase() === "google"
	);
}
