/**
 * ssr-safety.test.ts — nothing reachable from a package barrel may need a browser
 * to be imported.
 *
 * Next renders pages on the server, so importing `@actioneditor/core` evaluates every
 * module the barrel re-exports in Node, where `self`, `window` and `document` do
 * not exist. A worker's source file is the dangerous case: it assigns
 * `self.onmessage` at module scope, which is correct for a worker entry and fatal
 * anywhere else.
 *
 * That is not hypothetical. `video/index.ts` re-exported `decode-worker`, whose
 * TypeScript half wired up `self.onmessage` at module scope, so every server
 * render that reached the barrel threw `ReferenceError: self is not defined` and
 * returned 500. In production that meant `/worker` — the page the SaladCloud
 * controller loads to run the relay at all — failed on every request for weeks,
 * along with the editor page, while the deployment stayed green because a build
 * never evaluates it.
 *
 * Two guards: worker sources stay out of the barrels, and the one that broke
 * actually imports under Node.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

/** A worker's source: `x.worker.ts`, or `x-worker.ts` next to its client. */
const WORKER_FILE = /(?:\.worker|-worker)\.ts$/;

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules" || entry.startsWith(".")) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (entry.endsWith(".ts")) out.push(full);
	}
	return out;
}

const allFiles = walk(resolve(repoRoot, "packages"));

test("no barrel re-exports a worker's source", () => {
	// `export *` on a worker source is the bug: it drags module-scope `self` into
	// whatever imports the barrel. A `import type` from one is fine — types are
	// erased — and so is `new Worker(new URL("./x.worker.ts", import.meta.url))`,
	// which never imports the module at all.
	const barrels = allFiles.filter((f) => f.endsWith("/index.ts"));
	assert.ok(barrels.length > 0, "there are barrels to check");

	const offenders: string[] = [];
	for (const barrel of barrels) {
		const source = readFileSync(barrel, "utf8");
		for (const match of source.matchAll(
			/^export\s+\*\s+from\s+"\.\/([^"]+)"/gm,
		)) {
			const target = match[1];
			if (WORKER_FILE.test(`${target}.ts`)) {
				offenders.push(`${relative(repoRoot, barrel)} -> ${target}`);
			}
		}
	}
	assert.deepEqual(
		offenders,
		[],
		"a worker source in a barrel means every server render evaluates its module scope",
	);
});

test("a worker's module scope stays inside its source string or its entry", () => {
	// decode-worker.ts is the protocol plus the worker body as a string. Every
	// `self` in it must sit inside that string; one outside is the regression.
	const path = resolve(
		repoRoot,
		"packages/actioneditor-core/src/video/decode-worker.ts",
	);
	const source = readFileSync(path, "utf8");

	const stringStart = source.indexOf("export const decodeWorkerCode = `");
	assert.ok(stringStart > 0, "the worker body is still a template string");
	// Comments off first: the header above those lines explains this rule, and it
	// has to be able to name the thing it forbids.
	const beforeString = source
		.slice(0, stringStart)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");

	assert.doesNotMatch(
		beforeString,
		/\bself\b/,
		"decode-worker's TypeScript half must not touch self — the barrel's consumers render on a server",
	);
	assert.match(
		source.slice(stringStart),
		/self\.onmessage/,
		"the worker body still installs its handler",
	);
});

test("no module scope boots an engine that needs a canvas", () => {
	// The second instance of this bug: engine-store.ts called
	// `coreTitleEngine.initialize(1920, 1080)` at module scope, and TitleEngine
	// reached for `document.createElement("canvas")` when OffscreenCanvas is
	// absent — always true in Node. Every server render that pulled the store
	// logged `ReferenceError: document is not defined` and intermittently 500'd
	// `/worker`. The call was also redundant: the store's own async `initialize`
	// action already does it, on the client, where a canvas exists.
	const offenders: string[] = [];
	for (const file of allFiles) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			// Column 0 means module scope: no function, no hook, no store action.
			if (/^[a-zA-Z_$][\w$.]*\.initialize\s*\(/.test(line)) {
				offenders.push(`${relative(repoRoot, file)}: ${line.trim()}`);
			}
		}
	}
	assert.deepEqual(
		offenders,
		[],
		"initialize() at module scope runs during SSR — move it into a client-side action or effect",
	);
});

test("TitleEngine.initialize is inert without a canvas instead of throwing", async () => {
	const { TitleEngine } = await import(
		"../packages/actioneditor-core/src/text/title-engine"
	);
	const engine = new TitleEngine();

	assert.equal(
		typeof OffscreenCanvas,
		"undefined",
		"this test only means something where Node has no canvas backend",
	);
	// Importing and initializing must be survivable on a server...
	assert.doesNotThrow(() => engine.initialize(1920, 1080));
	// ...but anything that actually needs to measure glyphs should say so plainly
	// rather than dying on a null context.
	assert.throws(
		() =>
			engine.measureText("hello", {
				fontSize: 48,
				lineHeight: 1.2,
			} as never),
		/browser or worker/,
	);
});

test("decode-worker imports in Node, which is what a server render does", async () => {
	const module = await import(
		"../packages/actioneditor-core/src/video/decode-worker"
	);
	// The decoder needs exactly these; the deleted half exported a second,
	// never-started copy of the same logic.
	assert.equal(typeof module.createDecodeWorkerUrl, "function");
	assert.equal(typeof module.createDecodeWorkerBlob, "function");
	assert.equal(typeof module.decodeWorkerCode, "string");
});

// Every editor page rendered on the server threw this, 123 times in a week:
// useTour worked out isFirstStep/isLastStep during render by calling skipIf,
// and nearly every skipIf is `() => !document.querySelector(...)`.
test("useTour renders on the server when steps check the DOM in skipIf", async () => {
	const { createElement } = await import("react");
	const { renderToString } = await import("react-dom/server");
	const { createTour } = await import(
		"../packages/actioneditor-editor/tour/createTour"
	);
	assert.equal(typeof document, "undefined");
	const step = (id: string) => ({
		id,
		target: `#${id}`,
		title: id,
		description: id,
		position: "center" as const,
		skipIf: () => !document.querySelector(`#${id}`),
	});
	const tour = createTour({
		id: "ssr-safety",
		label: "SSR safety",
		storageKey: "ssr-safety-tour",
		steps: [step("a"), step("b")],
	});
	function Probe() {
		const t = tour.useTour();
		return createElement("i", null, `${t.isFirstStep}/${t.isLastStep}`);
	}
	assert.match(renderToString(createElement(Probe)), /true\/false/);
});

console.log("ssr-safety: all assertions passed");
